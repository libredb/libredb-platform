# Upgrade from 1.3.1 to 1.4.0

Release 1.4.0 moves LibreDB Studio from 1.1.0 to 2.3.0.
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

## 1. Find the connections the upgrade affects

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
- `the migration refuses it`: the migration job would fail on this row.
  With Docker, 1.3.1 then keeps running; on Kubernetes Platform is down until the row is corrected and the upgrade runs again.
  Platform never writes such a row, so it came from SQL run by hand, also when its connection is deleted.
  Take the key out of the `definition` column the same way, then enter the connection's credentials again in Platform, because each stored credential opens only with the exact definition it was sealed for.

## 2. Upgrade with Docker

Run every command as root on the install host.

1. Stop Studio, so that the backup holds everything its users saved:

   ```sh
   docker compose -p libredb -f /opt/libredb/compose.yaml stop studio
   ```

2. Take a backup set as [restore.md](../../installer/docs/runbooks/restore.md#back-up) describes, and copy the installer of 1.3.1, your configuration and the license file that it names into it.
   The set is the only way back to 1.3.1.
   Set `BACKUP` to the directory that the backup printed:

   ```sh
   BACKUP=/var/backups/libredb/20261216T120000Z
   cp /opt/libredb/bin/libredb-installer "${BACKUP:?}/libredb-installer-1.3.1"
   cp "${LIBREDB_CONFIG:?}" /etc/libredb/platform.license "${BACKUP:?}/"
   ```

3. Follow the [upgrade runbook](../../installer/docs/runbooks/upgrade.md) from its step 2; its `apply` starts Studio 2.3.0.

## 3. Upgrade on Kubernetes

1. When Argo CD deploys the chart, turn off automated sync for the application, which would start Studio again at once.
2. Stop Studio:

   ```sh
   kubectl -n libredb scale deployment libredb-studio --replicas=0
   kubectl -n libredb wait --for=delete pod -l app.kubernetes.io/name=studio --timeout=180s
   ```

3. Take a backup set with the commands of [Back up and restore](install-kubernetes.md#back-up-and-restore), and keep the chart of 1.3.1 and your values with it, outside the cluster.
   The set is the only way back to 1.3.1.
4. Wait until Studio's last report is older than 2 minutes:

   ```sh
   sleep 120
   ```

5. Upgrade, without `--atomic`, or sync the application to the chart of 1.4.0 and then turn automated sync on again:

   ```sh
   helm upgrade libredb charts/libredb-platform -n libredb -f libredb-values.yaml \
     --set-file platform.license.value=acme.license --wait --wait-for-jobs --timeout 10m
   ```

6. The upgrade starts Studio with the replicas of your values.
   With `studio.autoscaling.enabled` the chart sets no replica count, so start it yourself:

   ```sh
   kubectl -n libredb scale deployment libredb-studio --replicas=1
   ```

Studio must be stopped because of its own store: Kubernetes starts the new pod before it stops the old one, and a Studio 1.x that reads a credential Studio 2.x stored drops it, and deletes it for good with its next save.
The upgrade's bootstrap job checks this before anything changes:

- It refuses while an instance of Studio 1.x reported within the last 2 minutes; `kubectl -n libredb logs job/libredb-bootstrap` names the instance and the command that stops it.
- When it sees none, it waits 45 seconds and looks once more, because a Studio that has just started may miss its first report and sends the next one 30 seconds later; `kubectl -n libredb logs job/libredb-bootstrap -c studio-wait` says so meanwhile.
- It refuses when PostgreSQL does not answer, and names what to do.

The check does not replace the stop: it cannot see a Studio 1.x that starts after the second look, or one whose reports keep failing.
A refused or failed upgrade leaves Studio stopped; fix the cause and run the upgrade again.
`--atomic` or `helm rollback` would instead start Studio 1.x on a store that Studio 2.x may have written, with the same loss.

## 4. Check

Run the checks of the guide you followed.
Within a minute, Studio's admin Overview page lists the connections Studio skips with the reason, and so does the database, through the same commands as in step 1:

```sql
SELECT instance_id, studio_version, skipped FROM bridge.studio_instance WHERE last_seen_at > now() - interval '2 minutes';
```

Seal the credentials in Studio's store in the new form when you no longer plan to go back to 1.3.1; until then Studio logs a warning after each start, when it first reads that store.
[Studio's stored credentials](../../installer/docs/runbooks/studio-stored-credentials.md) describes the steps.

## Go back to 1.3.1

The only way back is the backup set you took before the upgrade, with the release that took it.
Everything written since the backup is lost: connections, grants, revocations, query events, and what users saved in Studio.

With Docker, restore the set as [Restore](../../installer/docs/runbooks/restore.md#restore) describes, with two differences:

- Remove the `studio` section from the configuration when you added one, because 1.3.1 does not know it.
- In its step 3, run `apply` with the installer of the set, `"${BACKUP:?}/libredb-installer-1.3.1"`, instead of `/opt/libredb/bin/libredb-installer`.

On Kubernetes, the chart of 1.3.1 refuses to run in a namespace that 1.4.0 upgraded:

1. Check that the backup set is complete and outside the cluster: deleting the namespace deletes every Secret, database and attachment in it.
2. Remove the installation:

   ```sh
   helm -n libredb uninstall libredb --wait
   kubectl delete namespace libredb --wait=true
   ```

3. Restore the set with the chart and the values of 1.3.1, as [Back up and restore](install-kubernetes.md#back-up-and-restore) describes.

With an external PostgreSQL, in either mode, the DBA puts back the site's own backup of the databases `libredb` and `keycloak` while Platform, Studio and Keycloak are stopped.
Into the existing database `libredb`, the DBA first drops what 1.4.0 left, because the backup does not name its new tables:

```sql
DROP SCHEMA IF EXISTS platform, bridge, studio CASCADE;
```
