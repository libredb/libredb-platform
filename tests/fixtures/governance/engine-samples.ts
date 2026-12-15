/**
 * Sample connections built from the engine catalog for the tests of the connection schemas and of the bridge contract:
 * for each governable engine, the smallest definition and credential set Platform accepts and Studio's row admission
 * admits, with values inside each key's domain.
 */
import type { CatalogEntry, ValueDomain } from '../../../src/shared/lib/engine-catalog/catalog'
import { INTERIM_ENGINE_RULES } from '../../../src/features/connections/lib/interim-key-rules'

export const PEM = '-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END CERTIFICATE-----'
export const KEY_PEM = '-----BEGIN PRIVATE KEY-----\nMIIBszCCAVmgAwIBAgIUQ2E=\n-----END PRIVATE KEY-----'

export type Values = Record<string, unknown>

export function isObject(value: unknown): value is Values {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// A copy of `base` with `value` at the dotted path, or without the path for undefined.
export function withPath(base: Values, keyPath: string, value: unknown): Values {
  const [head, ...rest] = keyPath.split('.')
  if (rest.length === 0) {
    const others = Object.fromEntries(Object.entries(base).filter(([key]) => key !== head))
    return value === undefined ? others : { ...others, [head]: value }
  }
  const nested = isObject(base[head]) ? base[head] : { mode: 'verify-full' }
  return { ...base, [head]: withPath(nested, rest.join('.'), value) }
}

// A value inside the key's domain that every interim rule of the six engines accepts.
export function sampleValue(keyPath: string, domain: ValueDomain | undefined, kind: string): unknown {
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
export function shownByDefault(entry: CatalogEntry, condition: { field: string; equals: string } | undefined): boolean {
  if (condition === undefined) return true
  const controller = entry.definition.find(({ path: key }) => key === condition.field)
  return controller?.control.default === condition.equals
}

// The smallest definition and credential set an engine accepts under its defaults: its required keys and nothing else,
// a key required by the server-level field, by a rule the catalog publishes or by an interim rule of Platform.
export function minimalConnection(entry: CatalogEntry): { definition: Values; credential: Values } {
  const interim = INTERIM_ENGINE_RULES[entry.id] ?? {}
  const published = new Map(
    [...entry.definition.map(({ path: key, rules }) => [key, rules] as const), ...entry.credentials.map(({ key, rules }) => [key, rules] as const)],
  )
  const required = (key: string) =>
    key === entry.serverLevelField || (published.get(key) ?? interim[key])?.required === true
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

