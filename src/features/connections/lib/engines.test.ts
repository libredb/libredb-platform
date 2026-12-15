import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { ENGINE_CATALOG, type CatalogEntry, type ValueDomain } from '@/shared/lib/engine-catalog/catalog'
import { PLAINTEXT_KEYS } from '@/shared/lib/sealing/lsb1'
import { STUDIO_ENV } from '../../../../installer/src/contracts/studio'
import { buildEngineSpec, ENGINE_IDS, engineSpec, isEngineId } from './engines'
import { INTERIM_ENGINE_RULES, INTERIM_PATH_RULES } from './interim-key-rules'

// Studio's contract manifest, vendored by scripts/vendor-studio-governance.mjs.
const MANIFEST_FILE = path.resolve(__dirname, '../../../../tests/fixtures/governance/contract-v1.json')
const manifest = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'))

const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END CERTIFICATE-----'
const KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END PRIVATE KEY-----'

const governable = ENGINE_CATALOG.filter((entry) => entry.governable)

type Values = Record<string, unknown>

function isObject(value: unknown): value is Values {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A copy of `base` with `value` at the dotted path, or without the path for undefined.
function withPath(base: Values, keyPath: string, value: unknown): Values {
  const [head, ...rest] = keyPath.split('.')
  if (rest.length === 0) {
    const others = Object.fromEntries(Object.entries(base).filter(([key]) => key !== head))
    return value === undefined ? others : { ...others, [head]: value }
  }
  const nested = isObject(base[head]) ? base[head] : { mode: 'verify-full' }
  return { ...base, [head]: withPath(nested, rest.join('.'), value) }
}

// A value inside the key's domain that every interim rule of the six engines accepts.
function sampleValue(keyPath: string, domain: ValueDomain | undefined, kind: string): unknown {
  if (domain?.type === 'boolean') return true
  if (domain?.type === 'integer') return domain.minimum + 1
  if (domain?.type === 'string' && domain.enum !== undefined) return domain.enum[0]
  if (kind === 'pem') return keyPath.toLowerCase().includes('key') ? KEY_PEM : PEM
  if (keyPath === 'host') return 'db.internal'
  if (keyPath === 'database') return '0'
  if (keyPath === 'authSource') return 'admin'
  if (keyPath === 'serviceName') return 'ORCLPDB1'
  return 'sample'
}

// Whether the key is drawn under the engine's defaults alone.
function shownByDefault(entry: CatalogEntry, condition: { field: string; equals: string } | undefined): boolean {
  if (condition === undefined) return true
  const controller = entry.definition.find(({ path: key }) => key === condition.field)
  return controller?.control.default === condition.equals
}

// The smallest definition and credential set an engine accepts under its defaults: its required keys and nothing else.
function minimal(entry: CatalogEntry): { definition: Values; credential: Values } {
  const interim = INTERIM_ENGINE_RULES[entry.id] ?? {}
  const required = (key: string) => key === entry.serverLevelField || interim[key]?.required === true
  let definition: Values = {}
  for (const { path: key, domain, control } of entry.definition) {
    if (required(key) && shownByDefault(entry, control.shownWhen)) {
      definition = withPath(definition, key, sampleValue(key, domain, control.kind))
    }
  }
  const credential: Values = {}
  for (const { key, control } of entry.credentials) {
    if (required(key) && shownByDefault(entry, control.shownWhen)) credential[key] = 'sample-secret'
  }
  return { definition, credential }
}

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
      for (const { path: key, domain, control } of entry.definition) {
        if (!shownByDefault(entry, control.shownWhen)) continue
        const good = withPath(base, key, sampleValue(key, domain, control.kind))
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
    expect(snowflake.credentialIssues({ host: 'acme' }, { user: 'u', password: 'token' }).map((issue) => issue.path)).toEqual([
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

  it('the interim rules keep the checks of the six hand-written engines that Studio does not publish yet', () => {
    // A host carries nothing that could change the URL Studio builds from it.
    for (const entry of governable.filter((candidate) => candidate.definition.some(({ path: key }) => key === 'host'))) {
      const spec = engineSpec(entry.id)
      for (const host of ['db.internal:5432', 'user@db.internal', 'db.internal/other', 'db.internal?x=1', 'a#b', 'a,b', 'a b']) {
        const definition = withPath(minimal(entry).definition, 'host', host)
        expect(issuePaths(spec.definition.safeParse(definition)), `${entry.id} ${host}`).toEqual(['host'])
      }
    }
    expect(issuePaths(engineSpec('mysql').definition.safeParse({ host: 'db.internal' }))).toEqual(['database'])
    expect(issuePaths(engineSpec('mssql').definition.safeParse({ host: 'db.internal' }))).toEqual(['database'])
    expect(issuePaths(engineSpec('oracle').definition.safeParse({ host: 'db.internal' }))).toEqual(['serviceName'])
    expect(issuePaths(engineSpec('oracle').definition.safeParse({ host: 'db.internal', serviceName: 'ORCL/PDB' }))).toEqual([
      'serviceName',
    ])
    expect(issuePaths(engineSpec('mssql').definition.safeParse({ host: 'h', database: 'd', instanceName: '1bad' }))).toEqual([
      'instanceName',
    ])
    expect(issuePaths(engineSpec('mongodb').definition.safeParse({ host: 'h', database: 'a/b' }))).toEqual(['database'])
    expect(issuePaths(engineSpec('redis').definition.safeParse({ host: 'h', database: 'zero' }))).toEqual(['database'])
    expect(issuePaths(engineSpec('postgres').definition.safeParse({ database: 'orders' }))).toEqual(['host'])
    expect(issuePaths(engineSpec('redis').credential.safeParse({ password: 'secret' }))).toEqual(['user'])
    expect(issuePaths(engineSpec('mysql').credential.safeParse({ user: 'reader' }))).toEqual(['password'])
  })

  it('an interim rule names only a key of its engine, and goes once Studio publishes a rule for the same key', () => {
    for (const [engine, rules] of Object.entries(INTERIM_ENGINE_RULES)) {
      expect(isEngineId(engine), engine).toBe(true)
      const entry = engineSpec(engine).entry
      for (const key of Object.keys(rules)) {
        const declared = [...entry.definition.map(({ path: own, rules: published }) => [own, published] as const),
          ...entry.credentials.map(({ key: own, rules: published }) => [own, published] as const)].find(([own]) => own === key)
        expect(declared, `${engine} ${key}`).toBeDefined()
        expect(declared![1], `Studio publishes a rule for ${engine} ${key}: remove the interim one`).toBeUndefined()
      }
    }
    for (const key of Object.keys(INTERIM_PATH_RULES)) {
      for (const entry of governable) {
        const declared = entry.definition.find(({ path: own }) => own === key)
        expect(declared?.rules, `Studio publishes a rule for ${entry.id} ${key}: remove the interim one`).toBeUndefined()
      }
    }
  })
})

describe('the rules a catalog entry publishes', () => {
  // A planted engine, as a Studio build that publishes field rules would list it.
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
        rules: { required: true, pattern: { source: '^[a-z]+$', flags: 'i' }, minLength: 2, maxLength: 5 },
      },
      {
        path: 'region',
        domain: { type: 'string' },
        control: { kind: 'text', label: 'Region' },
        rules: { required: false, requiredWhen: { field: 'mode', equals: 'b' } },
      },
      { path: 'skipObjectScan', domain: { type: 'boolean' }, control: { kind: 'checkbox', label: 'Skip object scan' } },
    ],
    credentials: [
      { key: 'user', control: { kind: 'text', label: 'User' }, rules: { required: true } },
      {
        key: 'password',
        control: { kind: 'secret', label: 'Token' },
        rules: { required: false, requiredWhen: { field: 'mode', equals: 'b' } },
      },
    ],
  }
  const spec = buildEngineSpec(planted)

  it('a required key, a pattern matched whole with its flags, and a length range', () => {
    expect(spec.definition.safeParse({ warehouse: 'Main' }).success).toBe(true)
    // A definition value is trimmed before the rules read it, as before the catalog.
    expect(spec.definition.safeParse({ warehouse: ' main ' }).data).toEqual({ warehouse: 'main' })
    expect(issuePaths(spec.definition.safeParse({}))).toEqual(['warehouse'])
    for (const warehouse of ['m', 'mainly', 'ma1n', 'main-']) {
      expect(issuePaths(spec.definition.safeParse({ warehouse })), warehouse).toEqual(['warehouse'])
    }
  })

  it('a key required while another holds a value', () => {
    expect(spec.definition.safeParse({ warehouse: 'main', mode: 'a' }).success).toBe(true)
    expect(issuePaths(spec.definition.safeParse({ warehouse: 'main', mode: 'b' }))).toEqual(['region'])
    expect(spec.definition.safeParse({ warehouse: 'main', mode: 'b', region: 'eu' }).success).toBe(true)

    expect(issuePaths(spec.credential.safeParse({}))).toEqual(['user'])
    expect(spec.credentialIssues({ warehouse: 'main' }, { user: 'u' })).toEqual([])
    expect(spec.credentialIssues({ warehouse: 'main', mode: 'b' }, { user: 'u' })).toEqual([
      { path: ['password'], message: 'Token is required' },
    ])
  })
})

describe('the engines Studio admits in an install', () => {
  // Studio 2.x admits no engine while GOVERNANCE_ALLOWED_ENGINES is unset and refuses to start on an engine no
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
