# Studio's stored credentials

Studio keeps what its users save in schema `studio`, and seals every credential in it with `STORAGE_ENCRYPTION_KEY`.
Studio 1.x sealed them as version 1, and Studio 2.x seals them as version 2, which binds each value to its place in the store.
After an upgrade to release 1.4.0 Studio reads both versions and writes version 2, so nothing has to happen at once.
The steps below seal the remaining version 1 values again and then refuse version 1 for good.

The credentials of the connections that Platform governs are not in this store: they are sealed to Studio's seal key, which [seal-key-rotation.md](seal-key-rotation.md) covers.

One setting drives the steps, `studio.storedCredentials` of the installer's configuration, or `platform.studioStoredCredentials` of the Helm values:

| Value | Effect |
| --- | --- |
| `accept-v1` | The default: Studio reads version 1 and version 2, and writes version 2; once a re-seal is recorded, it refuses version 1 here too |
| `reseal` | Studio starts with `STORAGE_ENCRYPTION_RESEAL=true`: it copies its tables to `<table>_pre_reseal_<time>`, seals every version 1 value as version 2, and records that version 1 is retired |
| `require-v2` | Studio starts with `STORAGE_ENCRYPTION_REQUIRE_V2=true`: it refuses version 1, and does not start on a store that records no re-seal |

A new installation of release 1.4.0 or later holds no version 1 value and can use `require-v2` from the start.

With Docker, run every command as root on the install host; `LIBREDB_CONFIG` names the configuration file you apply.
On Kubernetes, replace each `apply` with the `helm upgrade` of [the guide](../../../docs/deploy/install-kubernetes.md#upgrade).

## 1. Back up

Take a backup set as [restore.md](restore.md#back-up) describes, or on Kubernetes with the commands of [Back up and restore](../../../docs/deploy/install-kubernetes.md#back-up-and-restore).
The re-seal does not change the way back to release 1.3.1, which is its own backup set in either case.

## 2. Seal the values again

Set the value in the configuration:

```yaml
studio:
  storedCredentials: reseal
```

On Kubernetes, in the Helm values:

```yaml
platform:
  studioStoredCredentials: reseal
```

Apply it:

```sh
/opt/libredb/bin/libredb-installer apply -c "$LIBREDB_CONFIG"
```

Then read the record of the re-seal:

```sh
docker exec libredb-postgres-1 sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -U postgres -d libredb -c "SELECT value FROM studio.storage_meta WHERE key = '"'credential_envelope'"'"'
```

On Kubernetes, once the rollout is done:

```sh
kubectl -n libredb rollout status deployment libredb-studio --timeout=300s
kubectl -n libredb exec libredb-postgres-0 -- sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -h 127.0.0.1 -U postgres -d libredb -c "SELECT value FROM studio.storage_meta WHERE key = '"'credential_envelope'"'"'
```

Expected: `v2`.
Studio refuses to start, names the value in its log and changes nothing in two cases: a version 1 value does not open with `STORAGE_ENCRYPTION_KEY`, or it belongs to a connection whose engine this Studio does not serve, because its provider package is missing.
Set `accept-v1` and apply to run Studio again, then repair or remove that value, or add the provider package, and repeat this step.

## 3. Require version 2

Do this step right after the previous one, because `reseal` is not a value to keep: were the record of the re-seal ever lost, each start would seal the store again as it is then.
Set the value to `require-v2` and apply in the same way.
Expected: Studio starts, and its log no longer warns about version 1.

## 4. Remove the copies

The re-seal left one `<table>_pre_reseal_<time>` table per table of the store, which hold the version 1 values.
List them, and drop them once nobody needs them:

```sh
docker exec libredb-postgres-1 sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" psql -X -A -t -U postgres -d libredb -c "SELECT format('"'DROP TABLE %I.%I;'"', schemaname, tablename) FROM pg_tables WHERE schemaname = '"'studio'"' AND tablename LIKE '"'%\_pre\_reseal\_%'"'"'
```

The command prints the `DROP TABLE` statements and runs none of them.

## After a restore

A backup set taken before the re-seal brings the version 1 values back without the record, and [restore.md](restore.md#restore) drops the newer tables first.
Set `accept-v1` before the `apply` that follows such a restore, because `require-v2` stops Studio from starting on it, and then repeat the steps above.
