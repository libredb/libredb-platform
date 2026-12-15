/**
 * The database engines Platform governs, built from the engine catalog of the pinned Studio build
 * (src/shared/lib/engine-catalog): for each governable engine, the strict schema of its connection definition, the
 * strict schema of the credential set sealed for each access level, the keys the connection form draws, and the
 * least-privilege guidance where Platform has some.
 *
 * Nothing here lists an engine. A definition holds only the engine's definition keys of the catalog, each with a value
 * in its domain, so Studio's row admission never skips it as DEFINITION_INVALID or DEFINITION_HAS_SECRET; the server-level
 * field is required, so it is never SERVER_LEVEL_NOT_ALLOWED. A credential set holds only the engine's credential keys,
 * which the sealer admits for that engine. A key the catalog draws only under another key's value is refused while that
 * value does not hold, the controlling key read as its default when absent, because the engine never reads it then.
 * The rules a catalog key publishes are checked as Studio's admission checks them: each but the host rule only while the
 * key is shown, the host rule (host-rule.ts) whenever a host is present.
 *
 * Nothing here runs only on the server, so the connection form validates with the same schemas.
 */
import { z } from 'zod'
import {
  GOVERNABLE_ENGINE_IDS,
  governableEngine,
  isGovernableEngineId,
  type CatalogEntry,
  type FieldControl,
  type HostForm,
  type KeyRules,
  type ValueDomain,
} from '@/shared/lib/engine-catalog/catalog'
import type { CredentialSet } from '@/shared/lib/sealing/lsb1'
import { hostRuleAccepts } from './host-rule'
import { LEAST_PRIVILEGE_GUIDANCE, type LeastPrivilegeGuidance } from './least-privilege-guidance'

export type { LeastPrivilegeGuidance }

/** The engines Platform offers, by their Studio type id: the governable engines of the catalog, in its order. */
export const ENGINE_IDS = GOVERNABLE_ENGINE_IDS

/** A Studio type id that `isEngineId` accepted. */
export type EngineId = string

/** A connection definition: the non-secret fields Studio reads from bridge.connections_v1. */
export type ConnectionDefinition = Readonly<Record<string, unknown>>

/** A key the connection form draws, with the rules it is checked by. */
export interface FormKey {
  /** The definition path, dotted for a key of a nested object, or the credential key. */
  readonly key: string
  readonly control: FieldControl
  /** The value domain of a definition key; a credential is always text. */
  readonly domain?: ValueDomain
  /** Whether the key is required whenever it is drawn. */
  readonly required: boolean
}

/** A refusal of a credential key that depends on the definition, by its path within the credential set. */
export interface CredentialIssue {
  readonly path: readonly string[]
  readonly message: string
}

export interface EngineSpec {
  readonly id: EngineId
  readonly label: string
  readonly entry: CatalogEntry
  readonly definition: z.ZodType<ConnectionDefinition>
  /** The credential keys and values on their own; `credentialIssues` adds the checks that read the definition. */
  readonly credential: z.ZodType<CredentialSet>
  /** The refusals of a credential set under a definition: a key the engine does not read under it, or one it requires. */
  credentialIssues(definition: ConnectionDefinition, credential: CredentialSet): CredentialIssue[]
  readonly form: { readonly definition: readonly FormKey[]; readonly credentials: readonly FormKey[] }
  readonly guidance?: LeastPrivilegeGuidance
}

/**
 * Credential keys Platform never seals although an engine lists them: a connection string carries an address inside
 * the envelope, past the host the definition binds and the admin sees.
 */
const NOT_OFFERED_CREDENTIAL_KEYS: ReadonlySet<string> = new Set(['connectionString'])

/** The key a nested object of the definition needs whenever it is set: a TLS setting is read only with its mode. */
const NESTED_REQUIRED: Readonly<Record<string, string>> = { ssl: 'mode' }

/** The most characters a text value may hold, by the kind of its control. */
const MAX_CHARACTERS: Readonly<Record<FieldControl['kind'], number>> = {
  text: 4096,
  select: 4096,
  secret: 4096,
  integer: 4096,
  checkbox: 4096,
  textarea: 16384,
  pem: 16384,
}

const PEM = /^-----BEGIN [A-Z0-9 ]+-----[\s\S]*-----END [A-Z0-9 ]+-----\s*$/

/** The rules of a key as published, the server-level field required whether or not its rules say so. */
function rulesOf(entry: CatalogEntry, key: string, published: KeyRules | undefined): KeyRules {
  const rules = published ?? {}
  return key === entry.serverLevelField ? { ...rules, required: rules.required ?? 'nonEmpty' } : rules
}

/** What a host must be, by the form its engine's open reads it in. */
function hostRefusal(label: string, form: HostForm): string {
  switch (form.form) {
    case 'bare':
      return `${label} must be a host name or an IP address, with no user, port, path or options`
    case 'endpoint':
      return `${label} must be a URL such as ${form.schemes[0].scheme}://host:port, with no user, query or fragment`
    case 'reading':
      return `${label} does not name a host Studio reads`
  }
}

/** The schema of a text value: trimmed for a definition, exact for a credential, then checked by its rules. */
function textSchema(control: FieldControl, rules: KeyRules, required: boolean, trim: boolean): z.ZodType<string> {
  const { label } = control
  const text = z.string({ error: (issue) => (issue.input === undefined ? `${label} is required` : `${label} must be text`) })
  const max = MAX_CHARACTERS[control.kind]
  let schema = (trim ? text.trim() : text)
    .min(1, required ? `${label} is required` : `${label} must not be blank`)
    .max(max, `${label} must be at most ${max} characters`)
  // A required credential is not only whitespace, nonEmpty or nonBlank: a package's own seed check may skip a blank
  // one, and none signs in. It is kept as written; a definition value is trimmed already.
  if (!trim && rules.required !== undefined) schema = schema.refine((value) => value.trim() !== '', `${label} is required`)
  if (control.kind === 'pem') schema = schema.regex(PEM, `${label} must be PEM`)
  const { format, length, host } = rules
  if (format !== undefined) {
    // Tested as Studio tests it, so the pattern matches anywhere unless it anchors itself.
    const pattern = new RegExp(format.pattern, format.flags)
    schema = schema.refine((value) => pattern.test(value), `${label} does not have a form Studio accepts`)
  }
  if (length !== undefined) {
    // String length counts UTF-16 code units, as Studio counts them.
    schema = schema.refine(
      (value) => value.length >= length.min && value.length <= length.max,
      `${label} must be from ${length.min} to ${length.max} characters`,
    )
  }
  if (host !== undefined) schema = schema.refine((value) => hostRuleAccepts(host, value), hostRefusal(label, host))
  return schema
}

function valueSchema(domain: ValueDomain, control: FieldControl, rules: KeyRules, required: boolean): z.ZodType {
  const { label } = control
  const missing = (input: unknown, otherwise: string) => (input === undefined ? `${label} is required` : otherwise)
  switch (domain.type) {
    case 'boolean':
      return z.boolean({ error: (issue) => missing(issue.input, `${label} must be true or false`) })
    case 'integer':
      return z
        .number({ error: (issue) => missing(issue.input, `${label} must be a number`) })
        .int(`${label} must be a whole number`)
        .min(domain.minimum, `${label} must be from ${domain.minimum} to ${domain.maximum}`)
        .max(domain.maximum, `${label} must be from ${domain.minimum} to ${domain.maximum}`)
    case 'string':
      if (domain.enum !== undefined) {
        const values = domain.enum as [string, ...string[]]
        return z.enum(values, { error: (issue) => missing(issue.input, `${label} must be one of ${values.join(', ')}`) })
      }
      return textSchema(control, rules, required, true)
  }
}

/** The value of a top-level definition key, as the engine reads it: its control's default when absent or empty. */
function readValue(entry: CatalogEntry, definition: ConnectionDefinition, field: string): unknown {
  const value = definition[field]
  return value === undefined || value === '' ? entry.definition.find(({ path }) => path === field)?.control.default : value
}

function holds(entry: CatalogEntry, definition: ConnectionDefinition, condition: { field: string; equals: string }) {
  return String(readValue(entry, definition, condition.field)) === condition.equals
}

/** Whether the engine reads, and the form draws, a key with this control under the definition. */
export function keyShown(entry: CatalogEntry, control: FieldControl, definition: ConnectionDefinition): boolean {
  return control.shownWhen === undefined || holds(entry, definition, control.shownWhen)
}

/**
 * The key of a nested object that must be set for the object's other keys to be read, such as `ssl.mode` for
 * `ssl.caCert`, or undefined for a top-level key and for that key itself.
 */
export function nestedGate(path: string): string | undefined {
  const [head, ...rest] = path.split('.')
  const gate = NESTED_REQUIRED[head]
  return rest.length === 0 || gate === undefined || gate === rest.join('.') ? undefined : `${head}.${gate}`
}

/** How a condition reads in a sentence: the controlling key's label and the label of the value it must hold. */
function describe(entry: CatalogEntry, condition: { field: string; equals: string }): string {
  const controller = entry.definition.find(({ path }) => path === condition.field)
  const choice = controller?.control.choices?.find(({ value }) => value === condition.equals)
  return `${controller?.control.label ?? condition.field} is ${choice?.label ?? condition.equals}`
}

function valueAt(values: Readonly<Record<string, unknown>>, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((value, segment) => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[segment] : undefined), values)
}

/** A key whose requirement or presence depends on another key, which the object's own shape cannot express. */
interface ConditionalKey {
  readonly key: string
  readonly control: FieldControl
  readonly rules: KeyRules
}

/** The refusals of the keys of `values` that depend on the definition. */
function conditionalIssues(
  entry: CatalogEntry,
  keys: readonly ConditionalKey[],
  definition: ConnectionDefinition,
  values: Readonly<Record<string, unknown>>,
): CredentialIssue[] {
  const issues: CredentialIssue[] = []
  for (const { key, control, rules } of keys) {
    const path = key.split('.')
    const present = valueAt(values, key) !== undefined
    const shown = keyShown(entry, control, definition)
    if (!shown) {
      if (present) {
        issues.push({ path, message: `${control.label} is read only when ${describe(entry, control.shownWhen!)}` })
      }
      continue
    }
    // A required key the shape cannot require, because it is required only while it is shown.
    if (rules.required !== undefined && control.shownWhen !== undefined && !present) {
      issues.push({ path, message: `${control.label} is required` })
    }
  }
  return issues
}

/** Whether the object's own shape requires the key: required always, under no condition. */
function requiredByShape(control: FieldControl, rules: KeyRules): boolean {
  return rules.required !== undefined && control.shownWhen === undefined
}

/** Builds the schemas and form keys of one catalog entry. engineSpec builds each governable engine's once. */
export function buildEngineSpec(entry: CatalogEntry): EngineSpec {
  const definitionKeys: FormKey[] = []
  const definitionConditions: ConditionalKey[] = []
  const top: Record<string, z.ZodType> = {}
  const nested: Record<string, Record<string, z.ZodType>> = {}
  for (const { path, domain, control, rules: published } of entry.definition) {
    const rules = rulesOf(entry, path, published)
    const [head, ...rest] = path.split('.')
    const required = rest.length === 0 ? requiredByShape(control, rules) : NESTED_REQUIRED[head] === rest.join('.')
    const schema = valueSchema(domain, control, rules, required)
    if (rest.length === 0) top[head] = required ? schema : schema.exactOptional()
    else nested[head] = { ...nested[head], [rest.join('.')]: required ? schema : schema.exactOptional() }
    definitionKeys.push({ key: path, control, domain, required: requiredByShape(control, rules) })
    definitionConditions.push({ key: path, control, rules })
  }
  for (const [head, shape] of Object.entries(nested)) top[head] = z.strictObject(shape).exactOptional()

  const definition = z.strictObject(top).superRefine((value, ctx) => {
    for (const issue of conditionalIssues(entry, definitionConditions, value, value)) {
      ctx.addIssue({ code: 'custom', path: [...issue.path], message: issue.message })
    }
  })

  const credentialKeys: FormKey[] = []
  const credentialConditions: ConditionalKey[] = []
  const credentialShape: Record<string, z.ZodType> = {}
  for (const { key, control, rules: published } of entry.credentials) {
    if (NOT_OFFERED_CREDENTIAL_KEYS.has(key)) continue
    const rules = rulesOf(entry, key, published)
    const required = requiredByShape(control, rules)
    const schema = textSchema(control, rules, required, false)
    credentialShape[key] = required ? schema : schema.exactOptional()
    credentialKeys.push({ key, control, required })
    credentialConditions.push({ key, control, rules })
  }
  const paired = 'sslClientCert' in credentialShape && 'sslClientKey' in credentialShape
  const credential = z.strictObject(credentialShape).superRefine((value, ctx) => {
    if (!paired || (value.sslClientCert === undefined) === (value.sslClientKey === undefined)) return
    const missing = value.sslClientCert === undefined ? 'sslClientCert' : 'sslClientKey'
    ctx.addIssue({ code: 'custom', path: [missing], message: 'A TLS client certificate and its key are given together' })
  })

  const guidance = LEAST_PRIVILEGE_GUIDANCE[entry.id]
  return {
    id: entry.id,
    label: entry.displayName,
    entry,
    definition: definition as unknown as z.ZodType<ConnectionDefinition>,
    credential: credential as unknown as z.ZodType<CredentialSet>,
    credentialIssues: (definitionValue, credentialValue) =>
      conditionalIssues(entry, credentialConditions, definitionValue, credentialValue),
    form: { definition: definitionKeys, credentials: credentialKeys },
    ...(guidance === undefined ? {} : { guidance }),
  }
}

const SPECS = new Map<string, EngineSpec>()

/** The spec of a governable engine, built once; any other id throws. */
export function engineSpec(id: string): EngineSpec {
  let spec = SPECS.get(id)
  if (spec === undefined) {
    spec = buildEngineSpec(governableEngine(id))
    SPECS.set(id, spec)
  }
  return spec
}

export function isEngineId(value: string): value is EngineId {
  return isGovernableEngineId(value)
}

export { engineDisplayName } from '@/shared/lib/engine-catalog/catalog'
export { hostSummary } from '@/shared/lib/connection-host-summary'
