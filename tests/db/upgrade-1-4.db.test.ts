import { readFileSync } from 'fs'
import path from 'path'
import type { Client } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { engineSpec } from '../../src/features/connections/lib/engines'
import { connectPlatform, connectSuperuser } from './connect'
import { createFreshDatabase } from './fresh-database'

// The read-only query of docs/deploy/upgrade-1.4.md, which an operator runs on release 1.3.1 to find the connections
// the upgrade affects, held equal to what decides it afterwards: the definition schemas of the pinned Studio's engine
// catalog, and the CHECK of migration 20261215140000_definition_no_engine_secrets.

const DATABASE = 'libredb_upgrade_1_4'
const GUIDE = readFileSync(path.resolve(__dirname, '..', '..', 'docs', 'deploy', 'upgrade-1.4.md'), 'utf8')

const SKIPPED = 'Studio 2.x skips it: correct the host'
const CA_REFUSED = 'the next edit refuses its CA certificate'
const MIGRATION_REFUSED = 'the migration refuses it: take the credential key out of the definition'

function guideQuery(): string {
  const blocks = [...GUIDE.matchAll(/^cat > upgrade-check\.sql <<'SQL'\n([\s\S]*?)^SQL$/gm)]
  expect(blocks).toHaveLength(1)
  return blocks[0][1]
}

/** The definition Platform 1.3.x needed for each engine it offered, without the host. */
const ENGINES: Record<string, object> = {
  postgres: { database: 'app' },
  mysql: { database: 'app' },
  mssql: { database: 'app' },
  oracle: { serviceName: 'ORCLPDB1' },
  mongodb: {},
  redis: {},
}

/** Hosts of the form Platform 1.3.x accepted, `[A-Za-z0-9_.-]{1,253}`: the named cases and a deterministic sample. */
function hosts(): string[] {
  const named = [
    'db.example.com', 'DB.Example.com', 'localhost', 'my_db', '_srv.x', '1db', 'a-b_c.d', 'a.', 'a.b.', '10.0.0.1',
    'db.123', '127.1', '-db', 'db-', 'a.-b.c', 'a..b', '.a', '.', '-', '_', '010.0.0.1', '256.1.1.1', '1.2.3', '1.2.3.4.',
    'db.0x1f', '0x7f000001', '0x', '0xg', '12345', 'a'.repeat(63), 'a'.repeat(64), `x.${'b'.repeat(64)}`,
    `${'a'.repeat(62)}.`.repeat(4).slice(0, 251), `${'a'.repeat(62)}.`.repeat(5).slice(0, 253),
  ]
  const alphabet = 'ab-_.019xX'
  let seed = 7
  const next = (below: number) => {
    seed = (seed * 48271) % 2147483647
    return seed % below
  }
  const sampled = Array.from({ length: 3000 }, () => Array.from({ length: 1 + next(12) }, () => alphabet[next(alphabet.length)]).join(''))
  return [...new Set([...named, ...sampled])]
}

const PEM = '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----'
const CERTIFICATES = [PEM, `${PEM}\n`, `${PEM}\n${PEM}`, `subject=CN=db\n${PEM}`, `${PEM}\n# the old one`, `${PEM} \n\t`]

interface Row {
  id: string
  engine: string
  definition: Record<string, unknown>
  deleted: boolean
}

describe('the check before an upgrade to 1.4.0', () => {
  const expected = new Map<string, string>()
  let superuser: Client
  let found: Map<string, string>

  beforeAll(async () => {
    await createFreshDatabase(DATABASE)
    superuser = await connectSuperuser(DATABASE)
    const rows: Row[] = []
    const add = (engine: string, definition: Record<string, unknown>, finding: string | null, deleted = false) => {
      const id = `row-${rows.length}`
      rows.push({ id, engine, definition, deleted })
      if (finding !== null) expected.set(id, finding)
    }
    const accepts = (engine: string, definition: object) => engineSpec(engine).definition.safeParse(definition).success
    const engines = Object.keys(ENGINES)
    for (const [index, host] of hosts().entries()) {
      const engine = engines[index % engines.length]
      const definition = { host, ...ENGINES[engine] }
      add(engine, definition, accepts(engine, definition) ? null : SKIPPED)
    }
    for (const engine of engines.filter((candidate) => candidate !== 'mssql')) {
      for (const caCert of CERTIFICATES) {
        const definition = { host: 'db', ...ENGINES[engine], ssl: { mode: 'verify-ca', caCert } }
        add(engine, definition, accepts(engine, definition) ? null : CA_REFUSED)
      }
    }
    add('postgres', { host: '-db', database: 'app' }, null, true)
    add('postgres', { host: 'db', database: 'app', sslClientCert: 'x' }, MIGRATION_REFUSED, true)
    add('redis', { host: 'db', sentinelPassword: 'x' }, MIGRATION_REFUSED)
    add('mysql', { host: 'db', database: 'app', ssl: { mode: 'require', clientKey: 'x' } }, MIGRATION_REFUSED)

    // As release 1.3.1 holds them: without the new CHECK, and without the tenant and the user, which no finding reads.
    await superuser.query('ALTER TABLE platform.database_connections DROP CONSTRAINT database_connections_definition_no_secrets')
    await superuser.query(`SET session_replication_role = 'replica'`)
    await superuser.query(
      `INSERT INTO platform.database_connections (id, "tenantId", name, engine, definition, "readSecret", "createdById", "deletedAt")
       SELECT r ->> 'id', 't', r ->> 'id', r ->> 'engine', r -> 'definition', 'lsb1.0123456789abcdef.x', 'u',
              CASE WHEN (r ->> 'deleted')::boolean THEN now() END
       FROM jsonb_array_elements($1::jsonb) r`,
      [JSON.stringify(rows)],
    )
    // As libredb_platform, the role of the installer's db-shell.
    const platform = await connectPlatform(DATABASE)
    try {
      const result = await platform.query(guideQuery())
      found = new Map(result.rows.map((row: { id: string; finding: string }) => [row.id, row.finding]))
      expect(result.rows).toHaveLength(found.size)
    } finally {
      await platform.end()
    }
  })

  afterAll(async () => {
    await superuser.end()
  })

  it('finds exactly the connections the new schemas refuse and the rows the new CHECK refuses', () => {
    expect([...expected.values()].filter((finding) => finding === SKIPPED).length).toBeGreaterThan(500)
    expect([...expected.values()].filter((finding) => finding === CA_REFUSED)).toHaveLength(10)
    expect(Object.fromEntries(found)).toEqual(Object.fromEntries(expected))
  })

  it('names a row for the migration exactly when its CHECK refuses the row', async () => {
    const { rows } = await superuser.query(
      `SELECT id FROM platform.database_connections
       WHERE definition ?| ARRAY['user', 'password', 'connectionString', 'privateKey', 'privateKeyPassphrase', 'apiKeyId', 'apiKeySecret',
                                 'sslClientKey', 'sslClientCert', 'sentinelPassword', 'agentUser', 'agentPassword', 'sshTunnel']
          OR definition -> 'ssl' ?| ARRAY['clientKey']`,
    )
    expect([...found].filter(([, finding]) => finding === MIGRATION_REFUSED).map(([id]) => id).sort()).toEqual(rows.map((row) => row.id).sort())
  })
})
