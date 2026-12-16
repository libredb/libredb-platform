import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENGINE_CATALOG, type CatalogEntry, type ValueDomain } from '@/shared/lib/engine-catalog/catalog'
import { PLAINTEXT_KEYS } from '@/shared/lib/sealing/lsb1'
import { STUDIO_ENV } from '../../../../installer/src/contracts/studio'
import { buildEngineSpec, ENGINE_IDS, engineSpec, isEngineId } from './engines'
import {
  isObject,
  KEY_PEM,
  minimalConnection as minimal,
  PEM,
  sampleValue,
  shownByDefault,
  withPath,
  type Values,
} from '../../../../tests/fixtures/governance/engine-samples'

// Studio's contract manifest, vendored by scripts/vendor-studio-governance.mjs.
const MANIFEST_FILE = path.resolve(__dirname, '../../../../tests/fixtures/governance/contract-v1.json')
const manifest = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'))

const governable = ENGINE_CATALOG.filter((entry) => entry.governable)

function inDomain(domain: ValueDomain, value: unknown): boolean {
  switch (domain.type) {
    case 'string':
      return typeof value === 'string' && (domain.enum === undefined || domain.enum.includes(value))
    case 'integer':
      return Number.isSafeInteger(value) && (value as number) >= domain.minimum && (value as number) <= domain.maximum
    case 'boolean':
      return typeof value === 'boolean'
  }
}

// Whether Studio's row admission step 4 admits a definition for the engine: every leaf is a definition key of the
// entry with a value in its domain, and an object stands only above dotted keys.
function admitted(entry: CatalogEntry, definition: Values, prefix = ''): boolean {
  return Object.entries(definition).every(([key, value]) => {
    const keyPath = `${prefix}${key}`
    if (isObject(value)) {
      return entry.definition.some(({ path: other }) => other.startsWith(`${keyPath}.`)) && admitted(entry, value, `${keyPath}.`)
    }
    const declared = entry.definition.find(({ path: other }) => other === keyPath)
    return declared !== undefined && inDomain(declared.domain, value)
  })
}

function issuePaths(result: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }): string[] {
  return (result.error?.issues ?? []).map((issue) => issue.path.map(String).join('.'))
}

// What the six hand-written engine schemas accepted before the catalog, as stored rows hold it.
const STORED_DEFINITIONS: [string, Values][] = [
  ['postgres', { host: 'db.internal', database: 'orders' }],
  ['postgres', { host: 'pg-prod.acme.internal', port: 5432, database: 'acme_production', ssl: { mode: 'verify-full' } }],
  ['postgres', { host: 'db.internal', database: 'orders', skipObjectScan: true, ssl: { mode: 'verify-ca', caCert: PEM } }],
  ['mysql', { host: 'mysql-analytics.acme.internal', port: 3306, database: 'acme_analytics', ssl: { mode: 'require' } }],
  ['mssql', { host: 'sql.internal', instanceName: 'SQLEXPRESS', database: 'orders' }],
  ['mssql', { host: 'sql.internal', port: 1433, database: 'orders', ssl: { mode: 'require' } }],
  ['oracle', { host: 'ora.internal', port: 1521, serviceName: 'ORCLPDB1' }],
  ['oracle', { host: 'ora.internal', serviceName: 'ORCLPDB1', ssl: { mode: 'verify-full', caCert: PEM } }],
  ['mongodb', { host: 'mongo.internal', port: 27017 }],
  ['mongodb', { host: 'mongo.internal', database: 'app', authSource: 'admin', ssl: { mode: 'require', rejectUnauthorized: false } }],
  ['redis', { host: 'redis.acme.internal', port: 6379, database: '0' }],
  ['redis', { host: 'cache.internal', database: '2', ssl: { mode: 'verify-full', caCert: PEM, rejectUnauthorized: true } }],
]

const STORED_CREDENTIALS: [string, Values][] = [
  ['postgres', { user: 'libredb_read', password: 'read-secret' }],
  ['postgres', { user: 'libredb_read', password: 'read-secret', sslClientCert: PEM, sslClientKey: KEY_PEM }],
  ['mssql', { user: 'libredb_read', password: 'read-secret' }],
  ['redis', { user: 'default', password: 'seed_password' }],
]

describe('the engines Platform offers', () => {
  it('are the governable engines of the vendored catalog, never sqlite, duckdb or libredb', () => {
    expect(ENGINE_IDS.length).toBe(governable.length)
    expect([...ENGINE_IDS]).toEqual(governable.map((entry) => entry.id))
    for (const id of ['sqlite', 'duckdb', 'libredb', 'unknown']) {
      expect(isEngineId(id), id).toBe(false)
      expect(() => engineSpec(id), id).toThrow('is not an engine Platform offers')
    }
  })

  it('every engine accepts its minimal definition and credential set, and its schemas emit only what Studio admits', () => {
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      expect(spec.label, entry.id).toBe(entry.displayName)
      const { definition, credential } = minimal(entry)
      const parsed = spec.definition.safeParse(definition)
      expect(parsed.success, `${entry.id} ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
      expect(admitted(entry, parsed.data as Values), entry.id).toBe(true)
      const sealed = spec.credential.safeParse(credential)
      expect(sealed.success, `${entry.id} ${JSON.stringify(sealed.error?.issues)}`).toBe(true)
      expect(spec.credentialIssues(parsed.data!, sealed.data!), entry.id).toEqual([])
    }
  })

  it('every definition key accepts a value of its domain and refuses one outside it', () => {
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      const base = minimal(entry).definition
      for (const { path: key, domain, control, rules } of entry.definition) {
        if (!shownByDefault(entry, control.shownWhen)) continue
        const good = withPath(base, key, sampleValue(key, domain, control.kind, rules))
        const parsed = spec.definition.safeParse(good)
        expect(parsed.success, `${entry.id} ${key} ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
        expect(admitted(entry, parsed.data as Values), `${entry.id} ${key}`).toBe(true)

        const outside =
          domain.type === 'boolean'
            ? ['true', 1, null]
            : domain.type === 'integer'
              ? [domain.minimum - 1, domain.maximum + 1, 1.5, String(domain.minimum)]
              : domain.enum !== undefined
                ? ['not-a-choice', 1, true]
                : [1, true, null, '   ', {}]
        for (const value of outside) {
          const refused = spec.definition.safeParse(withPath(base, key, value))
          expect(refused.success, `${entry.id} ${key} ${JSON.stringify(value)}`).toBe(false)
        }
      }
    }
  })

  it('a definition refuses a key its engine does not list, a credential of any engine and a key Studio never admits', () => {
    const credentialKeys = new Set(ENGINE_CATALOG.flatMap((entry) => entry.credentials.map(({ key }) => key)))
    const foreign: [string, unknown][] = [
      ...[...PLAINTEXT_KEYS, ...credentialKeys].map((key): [string, unknown] => [key, 'secret-value']),
      ['agentUser', 'agent'],
      ['agentPassword', 'secret-value'],
      ['sshTunnel', { host: 'bastion.internal' }],
      ['queryTimeout', 30],
      ['readOnly', true],
      ['ssl.clientKey', KEY_PEM],
      ['ssl.clientCert', PEM],
      ['ssl.verify', true],
      ['ssl', 'require'],
      ['host.name', 'x'],
    ]
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      for (const [key, value] of foreign) {
        const result = spec.definition.safeParse(withPath(minimal(entry).definition, key, value))
        expect(result.success, `${entry.id} ${key}`).toBe(false)
      }
    }
  })

  it('a credential set holds only the engine\'s credential keys, as strings, and never a connection string', () => {
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      const base = minimal(entry).credential
      for (const key of ['ssl', 'host', 'agentPassword', 'database']) {
        expect(spec.credential.safeParse({ ...base, [key]: 'x' }).success, `${entry.id} ${key}`).toBe(false)
      }
      const others = ENGINE_CATALOG.flatMap((other) => other.credentials.map(({ key }) => key))
      for (const key of others) {
        if (entry.credentials.some((own) => own.key === key)) continue
        expect(spec.credential.safeParse({ ...base, [key]: 'x' }).success, `${entry.id} ${key}`).toBe(false)
      }
      for (const { key } of entry.credentials) {
        expect(spec.credential.safeParse({ ...base, [key]: 42 }).success, `${entry.id} ${key}`).toBe(false)
      }
      // A connection string would carry an address inside the envelope, past the host the definition binds.
      expect(spec.credential.safeParse({ ...base, connectionString: 'postgres://db.internal/orders' }).success, entry.id).toBe(false)
      expect(spec.form.credentials.map(({ key }) => key), entry.id).not.toContain('connectionString')
    }
  })

  it('a TLS client certificate and its key are given together, and each must be PEM', () => {
    for (const entry of governable.filter((candidate) => candidate.tlsModes.length > 0)) {
      const spec = engineSpec(entry.id)
      const base = minimal(entry).credential
      expect(spec.credential.safeParse({ ...base, sslClientCert: PEM, sslClientKey: KEY_PEM }).success, entry.id).toBe(true)
      expect(issuePaths(spec.credential.safeParse({ ...base, sslClientCert: PEM })), entry.id).toEqual(['sslClientKey'])
      expect(issuePaths(spec.credential.safeParse({ ...base, sslClientKey: KEY_PEM })), entry.id).toEqual(['sslClientCert'])
      expect(spec.credential.safeParse({ ...base, sslClientCert: 'not pem', sslClientKey: KEY_PEM }).success, entry.id).toBe(false)
    }
  })

  it('a definition with ssl needs its mode, and an engine without TLS modes takes no ssl at all', () => {
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      const base = minimal(entry).definition
      if (entry.tlsModes.length === 0) {
        expect(spec.definition.safeParse({ ...base, ssl: { mode: 'require' } }).success, entry.id).toBe(false)
        continue
      }
      expect(issuePaths(spec.definition.safeParse({ ...base, ssl: { caCert: PEM } })), entry.id).toEqual(['ssl.mode'])
      expect(spec.definition.safeParse({ ...base, ssl: { mode: 'require', caCert: 'not pem' } }).success, entry.id).toBe(false)
    }
  })

  it("the server-level field is required and not blank, so Studio never skips the row as SERVER_LEVEL_NOT_ALLOWED", () => {
    const scoped = governable.filter((entry) => entry.serverLevelField !== null)
    expect(scoped.map((entry) => entry.id)).toContain('postgres')
    for (const entry of scoped) {
      const spec = engineSpec(entry.id)
      const field = entry.serverLevelField!
      const base = minimal(entry).definition
      expect(issuePaths(spec.definition.safeParse(withPath(base, field, undefined))), entry.id).toEqual([field])
      expect(issuePaths(spec.definition.safeParse(withPath(base, field, '   '))), entry.id).toEqual([field])
    }
  })

  it('a key shown only under another value is refused while that value does not hold, the controlling key read as its default when absent', () => {
    const redis = engineSpec('redis')
    const sentinel = { topology: 'sentinel', masterName: 'mymaster', sentinelNodes: 'sentinel-0:26379' }
    expect(redis.definition.safeParse(sentinel).success).toBe(true)
    // host is drawn for the standalone topology only, and topology reads standalone when absent.
    expect(issuePaths(redis.definition.safeParse({ ...sentinel, host: 'cache.internal' }))).toEqual(['host'])
    expect(issuePaths(redis.definition.safeParse({ host: 'cache.internal', masterName: 'mymaster' }))).toEqual(['masterName'])
    expect(redis.definition.safeParse({ host: 'cache.internal' }).success).toBe(true)

    // sentinelPassword is a credential shown only under the sentinel topology.
    const credential = { user: 'default', password: 'secret', sentinelPassword: 'sentinel-secret' }
    expect(redis.credential.safeParse(credential).success).toBe(true)
    expect(redis.credentialIssues(sentinel, credential)).toEqual([])
    expect(redis.credentialIssues({ host: 'cache.internal' }, credential)).toEqual([
      { path: ['sentinelPassword'], message: expect.stringContaining('Sentinel password') },
    ])

    // Snowflake reads the private key under key pair sign-in, its default, and the password under a token.
    const snowflake = engineSpec('snowflake')
    expect(snowflake.credentialIssues({ host: 'acme' }, { user: 'u', privateKey: KEY_PEM })).toEqual([])
    // Under key pair sign-in the private key is required and the password not read.
    expect(snowflake.credentialIssues({ host: 'acme' }, { user: 'u', password: 'token' }).map((issue) => issue.path)).toEqual([
      ['privateKey'],
      ['password'],
    ])
    expect(snowflake.credentialIssues({ host: 'acme', authMethod: 'pat' }, { user: 'u', password: 'token' })).toEqual([])
  })

  it('every definition and credential set the hand-written schemas of the six engines accepted parses to the same value', () => {
    for (const [engine, definition] of STORED_DEFINITIONS) {
      const parsed = engineSpec(engine).definition.safeParse(definition)
      expect(parsed.success, `${engine} ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
      expect(parsed.data, engine).toEqual(definition)
    }
    for (const [engine, credential] of STORED_CREDENTIALS) {
      const parsed = engineSpec(engine).credential.safeParse(credential)
      expect(parsed.success, `${engine} ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
      expect(parsed.data, engine).toEqual(credential)
    }
  })

  it("each engine's host is held to the form its open reads, as Studio's admission holds it", () => {
    const hosts = governable.filter((candidate) => candidate.definition.some(({ path: key }) => key === 'host'))
    expect(hosts.length).toBe(39)
    for (const entry of hosts) {
      const spec = engineSpec(entry.id)
      const form = entry.definition.find(({ path: key }) => key === 'host')!.rules!.host!
      const scheme = form.form === 'endpoint' ? `${form.schemes[0].scheme}://` : ''
      const smuggled = ['user@db.internal', 'db.internal?x=1', 'db.internal#a', 'a,b', 'a b', 'db.internal\tx']
      for (const host of form.form === 'endpoint' ? smuggled : [...smuggled, 'db.internal:5432', 'db.internal/other']) {
        const definition = withPath(minimal(entry).definition, 'host', `${scheme}${host}`)
        expect(issuePaths(spec.definition.safeParse(definition)), `${entry.id} ${host}`).toEqual(['host'])
      }
    }
    // A bare host may be an IPv6 address or end in one slash, which the open leaves off.
    for (const host of ['::1', '[fd00::7]', 'db.internal/', '10.0.0.7']) {
      expect(engineSpec('postgres').definition.safeParse({ host, database: 'orders' }).success, host).toBe(true)
    }
    // OPC UA's host is an endpoint URL, and Snowflake's an account name or its URL.
    const opcua = engineSpec('opcua').definition
    expect(opcua.safeParse({ host: 'opc.tcp://plc.internal:4840/line-1' }).success).toBe(true)
    expect(opcua.safeParse({ host: 'opc.tcp://plc.internal' }).success).toBe(true)
    expect(issuePaths(opcua.safeParse({ host: 'plc.internal' }))).toEqual(['host'])
    const snowflake = engineSpec('snowflake').definition
    for (const host of ['myorg-myacct', 'https://myorg-myacct.snowflakecomputing.com', 'xy12345.eu-central-1.snowflakecomputing.com']) {
      expect(snowflake.safeParse({ host, role: 'ANALYST' }).success, host).toBe(true)
    }
    expect(issuePaths(snowflake.safeParse({ host: 'https://app.snowflake.com', role: 'ANALYST' }))).toEqual(['host'])
  })

  it('a key the catalog requires is required while it is shown, and a secret one may not be only whitespace', () => {
    expect(issuePaths(engineSpec('spark').definition.safeParse({}))).toEqual(['host'])
    expect(issuePaths(engineSpec('snowflake').definition.safeParse({ host: 'acme' }))).toEqual(['role'])
    expect(issuePaths(engineSpec('rabbitmq').credential.safeParse({ user: 'reader' }))).toEqual(['password'])
    expect(issuePaths(engineSpec('rabbitmq').credential.safeParse({ user: 'reader', password: '   ' }))).toEqual(['password'])
    expect(engineSpec('rabbitmq').credential.safeParse({ user: 'reader', password: ' secret ' }).data).toEqual({
      user: 'reader',
      password: ' secret ',
    })
    expect(issuePaths(engineSpec('databend').credential.safeParse({}))).toEqual(['user'])
    const redis = engineSpec('redis').definition
    expect(issuePaths(redis.safeParse({ topology: 'sentinel', sentinelNodes: 'sentinel-0:26379' }))).toEqual(['masterName'])
    expect(issuePaths(redis.safeParse({ topology: 'sentinel', masterName: 'mymaster', sentinelNodes: 'sentinel-0' }))).toEqual([
      'sentinelNodes',
    ])
  })

  it('every credential the catalog requires refuses a value of only whitespace, nonEmpty or nonBlank, and is never trimmed', () => {
    let checked = 0
    for (const entry of governable) {
      const spec = engineSpec(entry.id)
      const base = minimal(entry).credential
      for (const { key, rules } of entry.credentials) {
        if (rules?.required === undefined) continue
        // A PEM key is also refused as no PEM; every refusal is at the key.
        const paths = [...new Set(issuePaths(spec.credential.safeParse({ ...base, [key]: '   ' })))]
        expect([entry.id, key, paths]).toEqual([entry.id, key, [key]])
        checked += 1
      }
    }
    // databend user, rabbitmq user and password, snowflake user, private key and access token.
    expect(checked).toBe(6)
    expect(engineSpec('snowflake').credential.safeParse({ user: ' u ', privateKey: KEY_PEM }).data).toEqual({
      user: ' u ',
      privateKey: KEY_PEM,
    })
  })

  it("a published format and length range are checked as Studio's admission checks them", () => {
    expect(issuePaths(engineSpec('kubernetes').definition.safeParse({ host: 'k8s.internal', database: 'Default' }))).toEqual([
      'database',
    ])
    expect(issuePaths(engineSpec('rabbitmq').definition.safeParse({ host: 'mq.internal', amqpPort: '65536' }))).toEqual([
      'amqpPort',
    ])
    expect(engineSpec('rabbitmq').definition.safeParse({ host: 'mq.internal', amqpPort: '5672', apiPath: '/mq' }).success).toBe(true)
    const s3 = engineSpec('s3').credential
    expect(issuePaths(s3.safeParse({ user: 'ab' }))).toEqual(['user'])
    expect(s3.safeParse({ user: 'abc' }).success).toBe(true)
    expect(issuePaths(s3.safeParse({ user: 'a=bc' }))).toEqual(['user'])
  })

  it('refuses a definition that names no host while its form shows the host, as Studio skips such a row', () => {
    const takesHost = ENGINE_IDS.filter(engine => engineSpec(engine).form.definition.some(({ key }) => key === 'host'))
    expect(takesHost.length).toBeGreaterThan(30)
    for (const engine of takesHost) {
      expect(issuePaths(engineSpec(engine).definition.safeParse({})), engine).toContain('host')
    }
  })

  it("drops every check of the six hand-written engines that Studio's admission does not make", () => {
    // Studio admits each of these rows: no published rule, no seed check of the engine's package refuses them.
    const admittedNow: [string, Values][] = [
      ['mysql', { host: 'db.internal' }],
      ['mssql', { host: 'db.internal', instanceName: '1bad' }],
      ['oracle', { host: 'db.internal' }],
      ['oracle', { host: 'db.internal', serviceName: 'ORCL/PDB' }],
      ['mongodb', { host: 'h', database: 'a/b' }],
      ['redis', { host: 'h', database: 'zero' }],
    ]
    for (const [engine, definition] of admittedNow) {
      const parsed = engineSpec(engine).definition.safeParse(definition)
      expect(parsed.success, `${engine} ${JSON.stringify(definition)}`).toBe(true)
    }
    for (const engine of ['postgres', 'mysql', 'mssql', 'oracle', 'mongodb', 'redis']) {
      expect(engineSpec(engine).credential.safeParse({}).success, engine).toBe(true)
    }
  })
})

describe('the rules a catalog entry publishes', () => {
  // A planted engine, as a Studio build would publish it.
  const planted: CatalogEntry = {
    id: 'acme',
    displayName: 'Acme',
    governable: true,
    notGovernable: [],
    serverLevelField: null,
    tlsModes: [],
    definition: [
      {
        path: 'mode',
        domain: { type: 'string', enum: ['a', 'b'] },
        control: { kind: 'select', label: 'Mode', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], default: 'a' },
      },
      {
        path: 'warehouse',
        domain: { type: 'string' },
        control: { kind: 'text', label: 'Warehouse' },
        rules: { required: 'nonEmpty', format: { pattern: '^[A-Za-z]+$', flags: '' }, length: { min: 2, max: 5 } },
      },
      {
        path: 'region',
        domain: { type: 'string' },
        control: { kind: 'text', label: 'Region', shownWhen: { field: 'mode', equals: 'b' } },
        rules: { required: 'nonEmpty' },
      },
      {
        path: 'label',
        domain: { type: 'string' },
        control: { kind: 'text', label: 'Label' },
        rules: { format: { pattern: '\\p{L}', flags: 'u' }, length: { min: 2, max: 3 } },
      },
      { path: 'skipObjectScan', domain: { type: 'boolean' }, control: { kind: 'checkbox', label: 'Skip object scan' } },
    ],
    credentials: [
      { key: 'user', control: { kind: 'text', label: 'User' }, rules: { required: 'nonEmpty' } },
      {
        key: 'password',
        control: { kind: 'secret', label: 'Token', shownWhen: { field: 'mode', equals: 'b' } },
        rules: { required: 'nonBlank' },
      },
    ],
  }
  const spec = buildEngineSpec(planted)

  it('a required key, a format and a length range', () => {
    expect(spec.definition.safeParse({ warehouse: 'Main' }).success).toBe(true)
    // A definition value is trimmed before the rules read it, as before the catalog.
    expect(spec.definition.safeParse({ warehouse: ' Main ' }).data).toEqual({ warehouse: 'Main' })
    expect(issuePaths(spec.definition.safeParse({}))).toEqual(['warehouse'])
    for (const warehouse of ['m', 'mainly', 'ma1n', 'main-']) {
      expect(issuePaths(spec.definition.safeParse({ warehouse })), warehouse).toEqual(['warehouse'])
    }
  })

  it('a format matches anywhere unless it anchors itself, under its flags, and a length counts UTF-16 code units', () => {
    // One letter anywhere passes the unanchored `\p{L}`; a letter outside the BMP is two code units long.
    for (const label of ['1a2', 'é1', '\u{10400}']) {
      expect(spec.definition.safeParse({ warehouse: 'main', label }).success, label).toBe(true)
    }
    for (const label of ['123', 'a', '\u{10400}\u{10400}']) {
      expect(issuePaths(spec.definition.safeParse({ warehouse: 'main', label })), label).toEqual(['label'])
    }
  })

  it('a key shown under another value is required only while it is shown, and refused while it is hidden', () => {
    expect(spec.definition.safeParse({ warehouse: 'main', mode: 'a' }).success).toBe(true)
    expect(issuePaths(spec.definition.safeParse({ warehouse: 'main', mode: 'b' }))).toEqual(['region'])
    expect(spec.definition.safeParse({ warehouse: 'main', mode: 'b', region: 'eu' }).success).toBe(true)
    expect(issuePaths(spec.definition.safeParse({ warehouse: 'main', region: 'eu' }))).toEqual(['region'])

    expect(issuePaths(spec.credential.safeParse({}))).toEqual(['user'])
    expect(spec.credentialIssues({ warehouse: 'main' }, { user: 'u' })).toEqual([])
    expect(spec.credentialIssues({ warehouse: 'main', mode: 'b' }, { user: 'u' })).toEqual([
      { path: ['password'], message: 'Token is required' },
    ])
    expect(spec.credential.safeParse({ user: 'u', password: ' \t ' }).error?.issues).toEqual([
      expect.objectContaining({ path: ['password'], message: 'Token is required' }),
    ])
    expect(spec.credentialIssues({ warehouse: 'main', mode: 'b' }, { user: 'u', password: 'token' })).toEqual([])
  })
})

describe('the engines Studio admits in an install', () => {
  // Studio refuses to start while GOVERNANCE_ALLOWED_ENGINES is unset and on an engine no
  // installed package serves, so the installer writes exactly the governable engines of the pinned Studio's catalog,
  // and the chart passes the same value: installer/test/unit/kubernetes/chart.test.ts holds the chart's Studio env
  // equal to the installer's renderStudioEnv.
  it("the installer's Studio env names every engine Platform offers in GOVERNANCE_ALLOWED_ENGINES, and only those", () => {
    expect(STUDIO_ENV.GOVERNANCE_ALLOWED_ENGINES).toMatchObject({ producer: 'installer', value: ENGINE_IDS.join(','), when: 'always' })
    expect(manifest.engines.filter((entry: CatalogEntry) => entry.governable).map((entry: CatalogEntry) => entry.id)).toEqual([
      ...ENGINE_IDS,
    ])
  })
})
