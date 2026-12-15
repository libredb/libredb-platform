/**
 * Sample connections built from the engine catalog for the tests of the connection schemas and of the bridge contract:
 * for each governable engine, the smallest definition and credential set Platform accepts and Studio's row admission
 * admits, with values inside each key's domain.
 */
import type { CatalogEntry, KeyRules, ValueDomain } from '../../../src/shared/lib/engine-catalog/catalog'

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

// A value inside the key's domain that the rules the catalog publishes on it accept.
export function sampleValue(keyPath: string, domain: ValueDomain | undefined, kind: string, rules?: KeyRules): unknown {
  if (domain?.type === 'boolean') return true
  if (domain?.type === 'integer') return domain.minimum + 1
  if (domain?.type === 'string' && domain.enum !== undefined) return domain.enum[0]
  if (kind === 'pem') return keyPath.toLowerCase().includes('key') ? KEY_PEM : PEM
  if (rules?.host?.form === 'endpoint') {
    const [{ scheme, defaultPort }] = rules.host.schemes
    return `${scheme}://db.internal${defaultPort === undefined ? ':1' : ''}`
  }
  if (keyPath === 'host') return 'db.internal'
  if (keyPath === 'database') return '0'
  const { format } = rules ?? {}
  if (format === undefined) return 'sample'
  const sample = FORMATTED_SAMPLES.find((candidate) => new RegExp(format.pattern, format.flags).test(candidate))
  if (sample === undefined) throw new Error(`No sample value matches the published format of ${keyPath}`)
  return sample
}

// Values tried, in order, for a key whose published format refuses the plain sample.
const FORMATTED_SAMPLES = ['sample', '5672', '/', 'sentinel-0:26379']

// Whether the key is drawn under the engine's defaults alone.
export function shownByDefault(entry: CatalogEntry, condition: { field: string; equals: string } | undefined): boolean {
  if (condition === undefined) return true
  const controller = entry.definition.find(({ path: key }) => key === condition.field)
  return controller?.control.default === condition.equals
}

// The smallest definition and credential set an engine accepts under its defaults: the keys a row must carry, the
// server-level field and each key whose published rules require it, where they are shown, and nothing else.
export function minimalConnection(entry: CatalogEntry): { definition: Values; credential: Values } {
  const required = (key: string, rules: KeyRules | undefined) => key === entry.serverLevelField || rules?.required !== undefined
  let definition: Values = {}
  for (const { path: key, domain, control, rules } of entry.definition) {
    if (required(key, rules) && shownByDefault(entry, control.shownWhen)) {
      definition = withPath(definition, key, sampleValue(key, domain, control.kind, rules))
    }
  }
  const credential: Values = {}
  for (const { key, control, rules } of entry.credentials) {
    if (required(key, rules) && shownByDefault(entry, control.shownWhen)) {
      credential[key] = control.kind === 'pem' ? sampleValue(key, undefined, control.kind) : 'sample-secret'
    }
  }
  return { definition, credential }
}

