-- Added by hand: the definition refuses every credential key of the engine catalog, not only the shared ones.
-- Studio skips a definition that holds a credential key of its engine as DEFINITION_HAS_SECRET, and the engine catalog
-- adds keys of an engine's own, such as redis's sentinelPassword, besides the client certificate pair lsb1 maps into
-- ssl.clientKey and ssl.clientCert. The strict schemas of the connection actions keep all of them out already; this
-- CHECK is the database's own refusal. tests/db/bridge-connections.db.test.ts holds it to every credential key of the
-- vendored catalog, so a Studio release that adds one needs a migration like this one.
--
-- bridge.connections_v1 reads this table, so the lock is bounded as for a bridge change, and the new CHECK is added
-- NOT VALID and validated after, which scans the rows without blocking Studio's reads.
SET lock_timeout = '5s';

ALTER TABLE "platform"."database_connections" DROP CONSTRAINT "database_connections_definition_no_secrets";
ALTER TABLE "platform"."database_connections" ADD CONSTRAINT "database_connections_definition_no_secrets" CHECK (
  NOT ("definition" ?| ARRAY['user', 'password', 'connectionString', 'privateKey', 'privateKeyPassphrase',
                             'apiKeyId', 'apiKeySecret', 'sslClientKey', 'sslClientCert', 'sentinelPassword',
                             'agentUser', 'agentPassword', 'sshTunnel'])
  AND NOT (coalesce("definition" -> 'ssl', '{}'::jsonb) ?| ARRAY['clientKey'])
) NOT VALID;
ALTER TABLE "platform"."database_connections" VALIDATE CONSTRAINT "database_connections_definition_no_secrets";
