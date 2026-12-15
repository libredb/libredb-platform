# Upgrade from 1.3.1 to 1.4.0

Release 1.4.0 moves LibreDB Studio from 1.1.0 to 2.2.0.
This page holds what that move needs besides the usual upgrade, which the [Docker runbook](../../installer/docs/runbooks/upgrade.md) and the [Kubernetes guide](install-kubernetes.md#upgrade) describe.
Read it before the maintenance window, and follow it in order.

## What changes

- Every Studio user signs in to Studio once more, because its session cookie has a new name; while the Keycloak session lives, that needs no password.
  Platform's own sessions and the mobile app stay signed in.
- Studio 2.x checks each connection's host, and leaves out a connection whose host is no host name and no IP address, such as `db.123`, `127.1`, `-db` or `a..b`.
  Its users get `404`, and the connection is missing from their list.
- Studio 2.x seals the credentials in its own store in a new form, which Studio 1.x cannot read.
  The credentials of the connections Platform governs are sealed apart from that store and do not change.
- A person's metadata reads run on up to 2 more database sessions per connection besides `provider.poolMaxPerUser`.
  Raise the connection limit of each database login to `provider.poolMaxPerUser` plus 2 (5 by default) times the number of users granted the connection.

## 1. Back up

Take a backup set as [restore.md](../../installer/docs/runbooks/restore.md#back-up) (Docker) or [Back up and restore](install-kubernetes.md#back-up-and-restore) (Kubernetes) describes, and keep the installer binary or the chart of 1.3.1 and your configuration with it.
The set is the only way back to 1.3.1.

## 2. Find the connections the upgrade affects

Write the query to a file; it only reads:

```sh
cat > upgrade-check.sql <<'SQL'
WITH c AS (
  SELECT "id", "name", "engine", "deletedAt", "definition", "definition" ->> 'host' AS host,
         regexp_replace("definition" ->> 'host', '\.$', '') AS bare,
         "definition" #>> '{ssl,caCert}' AS ca
  FROM platform.database_connections
),
checked AS (
  SELECT *,
    host ~ '^((25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])$'
    OR (length(bare) BETWEEN 1 AND 253
        AND bare ~ '^[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?(\.[A-Za-z0-9_]([A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?)*$'
        AND bare !~* '(^|\.)([0-9]+|0x[0-9a-f]*)$') AS host_ok,
    ca IS NULL OR ca ~ '^-----BEGIN [A-Z0-9 ]+-----.*-----END [A-Z0-9 ]+-----\s*$' AS ca_ok,
    NOT ("definition" ?| ARRAY['user', 'password', 'connectionString', 'privateKey', 'privateKeyPassphrase',
                               'apiKeyId', 'apiKeySecret', 'sslClientKey', 'sslClientCert', 'sentinelPassword',
                               'agentUser', 'agentPassword', 'sshTunnel'])
    AND NOT (coalesce("definition" -> 'ssl', '{}'::jsonb) ?| ARRAY['clientKey']) AS migration_ok
  FROM c
)
SELECT "id", "name", "engine", host,
       CASE WHEN NOT migration_ok THEN 'the migration refuses it: take the credential key out of the definition'
            WHEN NOT host_ok THEN 'Studio 2.x skips it: correct the host'
            ELSE 'the next edit refuses its CA certificate' END AS finding
FROM checked
WHERE NOT migration_ok OR ("deletedAt" IS NULL AND NOT (host_ok AND ca_ok))
ORDER BY finding, "engine", "name";
SQL
```

Run it on the host of a Docker install:

```sh
/opt/libredb/bin/libredb-installer db-shell --as platform -c "$(cat upgrade-check.sql)"
```

Or on Kubernetes with a managed PostgreSQL:

```sh
kubectl -n libredb exec -i libredb-postgres-0 -- sh -c \
  'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -h 127.0.0.1 -U postgres -d libredb' < upgrade-check.sql
```

With an external PostgreSQL on Kubernetes, run the file with `psql` as `libredb_platform`.
No row means that nothing needs a change.
Otherwise each row names a connection and what to do:

- `Studio 2.x skips it`: an admin corrects the host in Platform and enters the connection's credentials again, before the upgrade.
- `the next edit refuses its CA certificate`: the connection keeps working, and the next change of its definition needs the certificate without text before its first `-----BEGIN` line or after its last `-----END` line.
- `the migration refuses it`: the migration job would fail on this row, and 1.3.1 would keep running.
  Platform never writes such a row, so it came from SQL run by hand, also when its connection is deleted; take the key out of the `definition` column the same way.

## 3. Upgrade

With Docker, follow the [upgrade runbook](../../installer/docs/runbooks/upgrade.md) from its step 2.
`apply` stops the old Studio container before it starts the new one.

On Kubernetes, stop Studio first:

```sh
kubectl -n libredb scale deployment libredb-studio --replicas=0
kubectl -n libredb wait --for=delete pod -l app.kubernetes.io/name=studio --timeout=180s
sleep 120
```

Then run `helm upgrade` as [Upgrade](install-kubernetes.md#upgrade) shows, without `--atomic`.
The reason is Studio's own store: Kubernetes starts the new pod before it stops the old one, and a Studio 1.x that reads a credential Studio 2.x stored drops it, and deletes it for good with its next save.
So the upgrade's bootstrap job refuses to go on while an instance of Studio 1.x reported within the last 2 minutes, which is what the `sleep` waits out.
`helm upgrade` then fails before it changes anything, the old release keeps running, and `kubectl -n libredb logs job/libredb-bootstrap` names the instance, its version and the command that stops it.
When the job sees no Studio 1.x, it waits 45 seconds and looks once more before it goes on, because a Studio that has just started may miss its first report and sends the next one 30 seconds later.
While it waits, `kubectl -n libredb logs job/libredb-bootstrap -c studio-wait` says why; an upgrade from 1.4.0 or later does not wait.
The check is a safety net and not a replacement for the stop: it cannot see a Studio 1.x that starts after the second look, or one whose reports keep failing.
The upgrade starts Studio again with the replicas of your values; until it succeeds, Studio stays stopped.
`--atomic`, or `helm rollback` after a failed upgrade, would bring Studio 1.x back on a store that Studio 2.x may have written, with the same loss; fix the cause and run the upgrade again instead.

## 4. Check

Run the checks of the guide you followed.
Within a minute, Studio's admin Overview page lists the connections Studio skips with the reason, and so does the database, through the same commands as in step 2:

```sql
SELECT instance_id, studio_version, skipped FROM bridge.studio_instance WHERE last_seen_at > now() - interval '2 minutes';
```

Seal the credentials in Studio's store in the new form when you no longer plan to go back to 1.3.1; until then Studio logs a warning after each start, when it first reads that store.
[Studio's stored credentials](../../installer/docs/runbooks/studio-stored-credentials.md) describes the steps.

## Go back to 1.3.1

The only way back is the backup set of step 1 with the release that took it.
Everything written since the backup is lost: connections, grants, revocations, query events, and what users saved in Studio.

With Docker, restore the set as [Restore](../../installer/docs/runbooks/restore.md#restore) describes, with two differences:

- Remove the `studio` section from the configuration when you added one, because 1.3.1 does not know it.
- In its step 3, run `apply` with the installer binary of 1.3.1 instead of `/opt/libredb/bin/libredb-installer`.

On Kubernetes, the chart of 1.3.1 refuses to run in a namespace that 1.4.0 upgraded.
Keep the backup set outside the cluster, uninstall the release, delete the namespace, and restore the set into a new one with the chart of 1.3.1, as [Back up and restore](install-kubernetes.md#back-up-and-restore) describes.
