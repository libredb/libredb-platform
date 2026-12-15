import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { PLAINTEXT_KEYS } from '@/shared/lib/sealing/lsb1'
import {
  CatalogEntrySchema,
  ENGINE_CATALOG,
  engineCredentialKeys,
  engineDisplayName,
  GOVERNABLE_ENGINE_IDS,
  governableEngine,
  isGovernableEngineId,
} from './catalog'

// Studio's contract manifest, vendored by scripts/vendor-studio-governance.mjs, which also writes the app's catalog.
const MANIFEST_FILE = path.resolve(__dirname, '../../../../tests/fixtures/governance/contract-v1.json')
const manifest = JSON.parse(readFileSync(MANIFEST_FILE, 'utf8'))

// Keys Studio never admits in a definition, for any engine (GOVERNANCE.md, "Row admission and skip codes").
const NEVER_IN_A_DEFINITION = ['agentUser', 'agentPassword', 'sshTunnel', 'ssl.clientKey', 'ssl.clientCert', 'queryTimeout', 'readOnly']

// The format of platform.database_connections.engine, the CHECK of the connections_v2 migration.
const ENGINE_COLUMN = /^[a-z][a-z0-9]{0,31}$/

const governable = ENGINE_CATALOG.filter((entry) => entry.governable)

describe('the engine catalog', () => {
  it("is the vendored manifest's engines section", () => {
    expect(ENGINE_CATALOG).toEqual(manifest.engines)
  })

  it('offers the governable engines only, and never one that opens a file on Studio\'s host', () => {
    expect(GOVERNABLE_ENGINE_IDS.length).toBeGreaterThan(6)
    expect([...GOVERNABLE_ENGINE_IDS]).toEqual(governable.map((entry) => entry.id))
    for (const id of ['sqlite', 'duckdb', 'libredb', 'canary', 'postgress', '']) {
      expect(isGovernableEngineId(id), id).toBe(false)
      expect(() => governableEngine(id), id).toThrow(`${JSON.stringify(id)} is not an engine Platform offers`)
    }
    for (const id of GOVERNABLE_ENGINE_IDS) {
      expect(isGovernableEngineId(id), id).toBe(true)
      expect(governableEngine(id).id).toBe(id)
    }
  })

  it('names an engine by its display name, and an engine it does not list by its id', () => {
    expect(engineDisplayName('mssql')).toBe('SQL Server')
    expect(engineDisplayName('sqlite')).toBe('SQLite')
    expect(engineDisplayName('unknownengine')).toBe('unknownengine')
  })

  it("lists each engine's own credential keys, and none for an engine it does not list", () => {
    expect(engineCredentialKeys('redis')).toContain('sentinelPassword')
    expect(engineCredentialKeys('postgres')).not.toContain('sentinelPassword')
    expect(engineCredentialKeys('canary')).toEqual([])
  })

  it('refuses an entry outside the shape GOVERNANCE.md "Engine catalog" defines', () => {
    const entry = governableEngine('postgres')
    expect(CatalogEntrySchema.safeParse(entry).success).toBe(true)
    const outside = [
      { ...entry, extra: true },
      { ...entry, definition: [{ ...entry.definition[0], control: { kind: 'radio', label: 'Host' } }] },
      { ...entry, definition: [{ ...entry.definition[0], domain: { type: 'number' } }] },
      { ...entry, credentials: [{ key: 'password', control: { kind: 'secret' } }] },
      { ...entry, credentials: [{ key: 'password', control: { kind: 'secret', label: 'Password' }, rules: { required: true } }] },
      { ...entry, definition: [{ ...entry.definition[0], rules: { format: { pattern: '^a$', flags: 'g' } } }] },
      { ...entry, definition: [{ ...entry.definition[0], rules: { length: { min: 5, max: 4 } } }] },
      { ...entry, definition: [{ ...entry.definition[0], rules: { host: { form: 'url' } } }] },
      { ...entry, definition: [{ ...entry.definition[0], rules: { host: { form: 'endpoint', schemes: [] } } }] },
    ]
    for (const candidate of outside) {
      expect(CatalogEntrySchema.safeParse(candidate).success, JSON.stringify(candidate).slice(0, 200)).toBe(false)
    }
  })
})

describe('the invariants Platform builds its connection form on', () => {
  const credentialKeys = new Set(ENGINE_CATALOG.flatMap((entry) => entry.credentials.map(({ key }) => key)))

  it('every engine id fits the engine column of platform.database_connections', () => {
    for (const entry of ENGINE_CATALOG) expect(entry.id, entry.id).toMatch(ENGINE_COLUMN)
  })

  it('a governable entry offers skipObjectScan, and one that is not governable says why and offers nothing', () => {
    for (const entry of ENGINE_CATALOG) {
      if (entry.governable) {
        expect(entry.notGovernable, entry.id).toEqual([])
        expect(entry.definition.map(({ path: key }) => key), entry.id).toContain('skipObjectScan')
      } else {
        expect(entry.notGovernable.length, entry.id).toBeGreaterThan(0)
        expect({ definition: entry.definition, credentials: entry.credentials, server: entry.serverLevelField }, entry.id).toEqual({
          definition: [],
          credentials: [],
          server: null,
        })
      }
    }
  })

  it('a server-level field is a definition key of its engine', () => {
    for (const entry of governable) {
      if (entry.serverLevelField === null) continue
      expect(entry.definition.map(({ path: key }) => key), entry.id).toContain(entry.serverLevelField)
    }
  })

  it('a select offers exactly the values of its domain, and a condition names a select of the same engine and one of its values', () => {
    for (const entry of governable) {
      const selects = new Map(
        entry.definition
          .filter(({ control }) => control.kind === 'select')
          .map(({ path: key, control }) => [key, (control.choices ?? []).map(({ value }) => value)]),
      )
      for (const { path: key, domain, control } of entry.definition) {
        if (control.kind === 'select') {
          expect(domain.type === 'string' ? domain.enum : undefined, `${entry.id} ${key}`).toEqual(selects.get(key))
        }
      }
      for (const { control } of [...entry.definition, ...entry.credentials]) {
        if (control.shownWhen === undefined) continue
        const { field, equals } = control.shownWhen
        expect(selects.get(field), `${entry.id} ${control.label}`).toContain(equals)
      }
    }
  })

  it('no definition key is drawn as a secret, holds a credential of any engine, or is a key Studio never admits in a definition', () => {
    for (const entry of governable) {
      for (const { path: key, control } of entry.definition) {
        expect(control.kind, `${entry.id} ${key}`).not.toBe('secret')
        expect(credentialKeys.has(key), `${entry.id} ${key} is a credential key`).toBe(false)
        expect([...PLAINTEXT_KEYS, ...NEVER_IN_A_DEFINITION], `${entry.id} ${key}`).not.toContain(key)
      }
    }
  })

  it('the ssl keys and the client certificate pair appear exactly where the engine lists TLS modes, with those modes', () => {
    for (const entry of governable) {
      const ssl = entry.definition.filter(({ path: key }) => key.startsWith('ssl.')).map(({ path: key }) => key)
      const keys = entry.credentials.map(({ key }) => key)
      if (entry.tlsModes.length === 0) {
        expect(ssl, entry.id).toEqual([])
        expect(keys, entry.id).not.toContain('sslClientCert')
        continue
      }
      expect(ssl, entry.id).toEqual(['ssl.mode', 'ssl.rejectUnauthorized', 'ssl.caCert'])
      const mode = entry.definition.find(({ path: key }) => key === 'ssl.mode')!
      expect(mode.domain, entry.id).toEqual({ type: 'string', enum: entry.tlsModes })
      expect(keys, entry.id).toEqual(expect.arrayContaining(['sslClientCert', 'sslClientKey']))
    }
  })

  it('every published pattern compiles with its flags, and only a host carries a host rule', () => {
    let rules = 0
    for (const entry of governable) {
      for (const { name, rules: keyRules } of [
        ...entry.definition.map(({ path: key, rules: published }) => ({ name: key, rules: published })),
        ...entry.credentials.map(({ key, rules: published }) => ({ name: key, rules: published })),
      ]) {
        if (keyRules === undefined) continue
        rules += 1
        expect(Object.keys(keyRules).length, `${entry.id} ${name}`).toBeGreaterThan(0)
        if (keyRules.format !== undefined) expect(() => new RegExp(keyRules.format!.pattern, keyRules.format!.flags)).not.toThrow()
        if (keyRules.host?.form === 'reading') {
          for (const form of keyRules.host.forms) expect(() => new RegExp(form.pattern, form.flags)).not.toThrow()
        }
        expect([entry.id, name, keyRules.host !== undefined && name !== 'host']).toEqual([entry.id, name, false])
      }
    }
    expect(rules).toBeGreaterThan(39)
  })

  it('a dotted path nests one level, below a prefix that is never a key itself', () => {
    for (const entry of governable) {
      const keys = new Set(entry.definition.map(({ path: key }) => key))
      for (const key of keys) {
        const segments = key.split('.')
        expect(segments.length, `${entry.id} ${key}`).toBeLessThanOrEqual(2)
        if (segments.length === 2) expect(keys.has(segments[0]), `${entry.id} ${key}`).toBe(false)
      }
    }
  })
})
