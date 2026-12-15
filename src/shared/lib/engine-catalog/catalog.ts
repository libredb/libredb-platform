/**
 * The engine catalog of the pinned Studio build: for each engine Studio's bundled provider packages serve, whether
 * governance admits it, and the definition keys and credential keys a connection of it may carry, each with its value
 * domain and the control a connection form draws it with (GOVERNANCE.md, "Engine catalog").
 *
 * scripts/vendor-studio-governance.mjs writes catalog.generated.json from the `engines` section of the vendored
 * contract-v1.json, and catalog.test.ts holds the two equal. It is parsed here once, when the module loads, so a file
 * outside the shape the contract defines stops every test and the server start instead of drawing a wrong form.
 * Nothing is fetched at runtime.
 *
 * It lives in the kernel because the sealer reads each engine's credential keys, and the connection feature builds its
 * schemas and its form from it.
 */
import { z } from 'zod'
import generated from './catalog.generated.json'

const CONTROL_KINDS = ['text', 'integer', 'checkbox', 'select', 'textarea', 'pem', 'secret'] as const
const NOT_GOVERNABLE_REASONS = ['opensLocalFile', 'singleWriterFile', 'serverLevelUnscoped'] as const

/** The value a key's control or rule compares another key with. */
const condition = z.strictObject({ field: z.string().min(1), equals: z.string() })

/**
 * The checks Studio's admission runs on a key beyond its domain, the field rules its provider package declares.
 * Optional until the Studio build Platform vendors publishes them; every member is checked where it is present.
 */
const KeyRulesSchema = z.strictObject({
  /** The key must be set and not blank. */
  required: z.boolean(),
  /** The key must be set and not blank while `field` holds `equals`. */
  requiredWhen: condition.optional(),
  /** A value that is set must match the whole pattern, as a JavaScript RegExp of this source and these flags. */
  pattern: z.strictObject({ source: z.string().min(1), flags: z.string().regex(/^[dgimsuvy]*$/) }).optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().positive().optional(),
})

const ControlSchema = z.strictObject({
  kind: z.enum(CONTROL_KINDS),
  label: z.string().min(1),
  choices: z.array(z.strictObject({ value: z.string(), label: z.string() })).min(1).optional(),
  default: z.union([z.string(), z.number()]).optional(),
  shownWhen: condition.optional(),
})

const DomainSchema = z.union([
  z.strictObject({ type: z.literal('string'), enum: z.array(z.string()).min(1).optional() }),
  z.strictObject({ type: z.literal('integer'), minimum: z.number().int(), maximum: z.number().int() }),
  z.strictObject({ type: z.literal('boolean') }),
])

const DefinitionKeySchema = z.strictObject({
  path: z.string().min(1),
  domain: DomainSchema,
  control: ControlSchema,
  rules: KeyRulesSchema.optional(),
})

const CredentialKeySchema = z.strictObject({
  key: z.string().min(1),
  control: ControlSchema,
  rules: KeyRulesSchema.optional(),
})

/** One engine's entry, exactly as GOVERNANCE.md "Engine catalog" defines it. */
export const CatalogEntrySchema = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  governable: z.boolean(),
  notGovernable: z.array(z.enum(NOT_GOVERNABLE_REASONS)),
  serverLevelField: z.string().min(1).nullable(),
  tlsModes: z.array(z.string().min(1)),
  definition: z.array(DefinitionKeySchema),
  credentials: z.array(CredentialKeySchema),
})

export type CatalogEntry = z.infer<typeof CatalogEntrySchema>
export type DefinitionKey = z.infer<typeof DefinitionKeySchema>
export type CredentialKey = z.infer<typeof CredentialKeySchema>
export type FieldControl = z.infer<typeof ControlSchema>
export type ValueDomain = z.infer<typeof DomainSchema>
export type KeyRules = z.infer<typeof KeyRulesSchema>

/** Every engine of the pinned Studio build's bundled packages, governable or not, by id in code unit order. */
export const ENGINE_CATALOG: readonly CatalogEntry[] = Object.freeze(z.array(CatalogEntrySchema).parse(generated))

const BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(ENGINE_CATALOG.map((entry) => [entry.id, entry]))

/** The ids of the engines Studio governs, which are the engines Platform offers, in catalog order. */
export const GOVERNABLE_ENGINE_IDS: readonly [string, ...string[]] = (() => {
  const ids = ENGINE_CATALOG.filter((entry) => entry.governable).map((entry) => entry.id)
  if (ids.length === 0) throw new Error('The engine catalog lists no governable engine')
  return Object.freeze(ids) as unknown as readonly [string, ...string[]]
})()

export function isGovernableEngineId(value: string): boolean {
  return BY_ID.get(value)?.governable === true
}

/** The catalog entry of a governable engine; any other id throws. */
export function governableEngine(id: string): CatalogEntry {
  const entry = BY_ID.get(id)
  if (entry === undefined || !entry.governable) throw new Error(`${JSON.stringify(id)} is not an engine Platform offers`)
  return entry
}

/** An engine's display name, or the id itself for an engine the catalog does not list, which a list still shows. */
export function engineDisplayName(id: string): string {
  return BY_ID.get(id)?.displayName ?? id
}

/** The credential keys the catalog lists for an engine, and none for an engine it does not list, such as the canary's. */
export function engineCredentialKeys(id: string): readonly string[] {
  return BY_ID.get(id)?.credentials.map(({ key }) => key) ?? []
}
