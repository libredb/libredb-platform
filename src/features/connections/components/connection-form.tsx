'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { z } from 'zod'
import { toast } from 'sonner'
import { Button } from '@/shared/components/ui/button'
import { Input } from '@/shared/components/ui/input'
import { Label } from '@/shared/components/ui/label'
import { Textarea } from '@/shared/components/ui/textarea'
import { ValidationError } from '@/shared/lib/errors'
import { canonicalDefinition, CanonicalJsonError } from '@/shared/lib/sealing/jcs'
import { createDatabaseConnection } from '../actions/create-database-connection'
import { updateDatabaseConnection } from '../actions/update-database-connection'
import {
  CONNECTION_ENVIRONMENTS,
  createDatabaseConnectionSchema,
  parseEngineFields,
  updateDatabaseConnectionSchema,
} from '../lib/database-connection.schema'
import {
  ENGINE_IDS,
  engineDisplayName,
  engineSpec,
  isEngineId,
  keyShown,
  nestedGate,
  type ConnectionDefinition,
  type EngineSpec,
  type FormKey,
} from '../lib/engines'

/**
 * The connection form. It draws the fields of the chosen engine from its entry in the engine catalog of the pinned
 * Studio build, through the keys engines.ts builds from it, so it offers only the definition keys, values and
 * credential keys Studio admits for that engine, each with the catalog's label and control, and it validates with the
 * schemas the actions use. A key the engine reads only under another key's value is drawn only then.
 *
 * It never receives a credential, so no credential input is ever prefilled. On an edit, empty credential inputs keep
 * the stored credentials, and a changed engine or definition asks for them again. Sending a read credential
 * needs the admin to confirm that it can only read, under the engine's least-privilege statements where Platform has
 * them.
 */

/** What the edit form takes of a connection: never a credential or an envelope. */
export interface ConnectionFormConnection {
  id: string
  name: string
  engine: string
  environment: string | null
  groupName: string | null
  definition: ConnectionDefinition
  active: boolean
  hasWriteCredential: boolean
}

/** The engines in the picker, by display name. */
const ENGINE_CHOICES = [...ENGINE_IDS]
  .map((id) => ({ id, label: engineDisplayName(id) }))
  .sort((a, b) => a.label.localeCompare(b.label))

/** The values of the definition inputs, keyed by their path such as `host` or `ssl.mode`. */
type DefinitionValues = Record<string, string | boolean | undefined>
type CredentialValues = Record<string, string>

/** The inputs of a stored definition, a nested object flattened into dotted paths. */
function definitionValues(definition: ConnectionDefinition): DefinitionValues {
  const values: DefinitionValues = {}
  const put = (key: string, value: unknown) => {
    values[key] = typeof value === 'boolean' ? value : String(value)
  }
  for (const [key, value] of Object.entries(definition)) {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const [nestedKey, nestedValue] of Object.entries(value)) put(`${key}.${nestedKey}`, nestedValue)
    } else {
      put(key, value)
    }
  }
  return values
}

/** A value as the schema takes it, or undefined for an input left empty. */
function definitionValue(key: FormKey, value: string | boolean | undefined): unknown {
  if (value === undefined || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (key.domain?.type === 'integer') return Number(value)
  return value
}

/** Whether the form draws a definition key: the engine reads it under the inputs, and its nested object is set. */
function definitionKeyShown(spec: EngineSpec, key: FormKey, values: DefinitionValues): boolean {
  const gate = nestedGate(key.key)
  if (gate !== undefined && (values[gate] === undefined || values[gate] === '')) return false
  return keyShown(spec.entry, key.control, values)
}

/** The definition the inputs describe for an engine: only the keys it draws, and a nested object only with its gate. */
function buildDefinition(spec: EngineSpec, values: DefinitionValues): Record<string, unknown> {
  const definition: Record<string, unknown> = {}
  for (const key of spec.form.definition) {
    if (!definitionKeyShown(spec, key, values)) continue
    const value = definitionValue(key, values[key.key])
    if (value === undefined) continue
    const [head, ...rest] = key.key.split('.')
    if (rest.length === 0) definition[head] = value
    else definition[head] = { ...(definition[head] as Record<string, unknown> | undefined), [rest.join('.')]: value }
  }
  return definition
}

/** A credential set from its inputs, or undefined when every input it draws is empty. */
function buildCredential(spec: EngineSpec, values: CredentialValues, definition: DefinitionValues): CredentialValues | undefined {
  const credential: CredentialValues = {}
  for (const { key, control } of spec.form.credentials) {
    if (!keyShown(spec.entry, control, definition)) continue
    if (values[key] !== undefined && values[key] !== '') credential[key] = values[key]
  }
  return Object.keys(credential).length === 0 ? undefined : credential
}

type FieldErrors = Record<string, string[]>

function issuesToFieldErrors(issues: readonly z.core.$ZodIssue[]): FieldErrors {
  const fieldErrors: FieldErrors = {}
  for (const issue of issues) {
    const key = issue.path.map(String).join('.')
    fieldErrors[key] = [...(fieldErrors[key] ?? []), issue.message]
  }
  return fieldErrors
}

function mergeFieldErrors(...all: FieldErrors[]): FieldErrors {
  const merged: FieldErrors = {}
  for (const errors of all) {
    for (const [key, messages] of Object.entries(errors)) {
      merged[key] = [...new Set([...(merged[key] ?? []), ...messages])]
    }
  }
  return merged
}

/** The write credential choice: none, keep the stored one, set a new one, or remove the stored one. */
type WriteChoice = 'none' | 'keep' | 'set' | 'remove'

// The messages of updateDatabaseConnection for the same refusal.
const REBIND_READ = 'A changed engine or definition needs the read credential again'
const REBIND_WRITE = 'A changed engine or definition needs the write credential again, or its removal'

const SELECT_CLASS =
  'h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-base outline-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/20 md:text-sm dark:bg-white/5 dark:border-white/10'
const CHECKBOX_CLASS = 'size-4 accent-primary'

function FieldError({ messages }: { messages: string[] | undefined }) {
  if (messages === undefined || messages.length === 0) return null
  return (
    <>
      {messages.map((message) => (
        <p key={message} className="text-xs text-destructive">
          {message}
        </p>
      ))}
    </>
  )
}

function OptionalHint({ required }: { required: boolean }) {
  return required ? null : <span className="text-xs text-muted-foreground">Optional</span>
}

interface TextFieldProps {
  id: string
  label: string
  required: boolean
  value: string
  onChange: (value: string) => void
  messages: string[] | undefined
  type?: 'text' | 'number' | 'password'
  multiline?: boolean
  placeholder?: string
}

function TextField({ id, label, required, value, onChange, messages, type = 'text', multiline = false, placeholder }: TextFieldProps) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Label htmlFor={id}>{label}</Label>
        <OptionalHint required={required} />
      </div>
      {multiline ? (
        <Textarea
          id={id}
          value={value}
          autoComplete="off"
          spellCheck={false}
          className="font-mono text-xs"
          onChange={(event) => onChange(event.target.value)}
        />
      ) : (
        <Input
          id={id}
          type={type}
          value={value}
          placeholder={placeholder}
          autoComplete={type === 'password' ? 'new-password' : 'off'}
          onChange={(event) => onChange(event.target.value)}
        />
      )}
      <FieldError messages={messages} />
    </div>
  )
}

function CheckboxField(props: {
  id: string
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  messages: string[] | undefined
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <input
          id={props.id}
          type="checkbox"
          className={CHECKBOX_CLASS}
          checked={props.checked}
          onChange={(event) => props.onChange(event.target.checked)}
        />
        <Label htmlFor={props.id}>{props.label}</Label>
      </div>
      <FieldError messages={props.messages} />
    </div>
  )
}

/** The id of the input of a key, its dots as hyphens, such as `definition-ssl-mode`. */
function inputId(prefix: string, key: string): string {
  return `${prefix}-${key.replaceAll('.', '-')}`
}

interface CatalogFieldProps {
  id: string
  formKey: FormKey
  value: string | boolean | undefined
  onChange: (value: string | boolean) => void
  messages: string[] | undefined
}

/** One key drawn by the kind of its catalog control. */
function CatalogField({ id, formKey, value, onChange, messages }: CatalogFieldProps) {
  const { control, required } = formKey
  const text = typeof value === 'string' ? value : ''
  switch (control.kind) {
    case 'checkbox':
      return <CheckboxField id={id} label={control.label} checked={value === true} onChange={onChange} messages={messages} />
    case 'select': {
      const absent = control.choices?.find((choice) => choice.value === control.default)
      return (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <Label htmlFor={id}>{control.label}</Label>
            <OptionalHint required={required} />
          </div>
          <select id={id} className={SELECT_CLASS} value={text} onChange={(event) => onChange(event.target.value)}>
            {/* The empty choice stores nothing, so the engine reads its default. */}
            <option value="">{absent === undefined ? 'None' : `Default (${absent.label})`}</option>
            {(control.choices ?? []).map((choice) => (
              <option key={choice.value} value={choice.value}>
                {choice.label}
              </option>
            ))}
          </select>
          <FieldError messages={messages} />
        </div>
      )
    }
    default:
      return (
        <TextField
          id={id}
          label={control.label}
          required={required}
          type={control.kind === 'integer' ? 'number' : control.kind === 'secret' ? 'password' : 'text'}
          multiline={control.kind === 'pem' || control.kind === 'textarea'}
          placeholder={control.default === undefined ? undefined : String(control.default)}
          value={text}
          onChange={onChange}
          messages={messages}
        />
      )
  }
}

interface CredentialFieldsProps {
  legend: string
  idPrefix: string
  spec: EngineSpec
  definition: DefinitionValues
  values: CredentialValues
  onChange: (key: string, value: string) => void
  errors: FieldErrors
  errorKey: string
  hint?: string
}

function CredentialFields({ legend, idPrefix, spec, definition, values, onChange, errors, errorKey, hint }: CredentialFieldsProps) {
  const shown = spec.form.credentials.filter(({ control }) => keyShown(spec.entry, control, definition))
  return (
    <fieldset className="space-y-3 rounded-md border border-border/60 p-4">
      <legend className="px-1 text-sm font-medium">{legend}</legend>
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
      {shown.length === 0 && <p className="text-xs text-muted-foreground">{spec.label} takes no credential here.</p>}
      <FieldError messages={errors[errorKey]} />
      {shown.map((formKey) => (
        <CatalogField
          key={formKey.key}
          id={inputId(idPrefix, formKey.key)}
          formKey={formKey}
          value={values[formKey.key]}
          onChange={(value) => onChange(formKey.key, String(value))}
          messages={errors[`${errorKey}.${formKey.key}`]}
        />
      ))}
    </fieldset>
  )
}

export function ConnectionForm({ connection }: { connection?: ConnectionFormConnection }) {
  const router = useRouter()
  const isEdit = connection !== undefined
  const [isPending, startTransition] = useTransition()

  if (connection !== undefined && !isEngineId(connection.engine)) {
    throw new Error(`Connection ${connection.id} has the engine ${connection.engine}, which Platform does not offer`)
  }
  const storedEngine = connection?.engine

  // A new connection starts with no engine chosen, so no engine is the form's default.
  const [engine, setEngine] = useState<string>(storedEngine ?? '')
  const [name, setName] = useState(connection?.name ?? '')
  const [environment, setEnvironment] = useState(connection?.environment ?? '')
  const [groupName, setGroupName] = useState(connection?.groupName ?? '')
  const [active, setActive] = useState(connection?.active ?? true)
  const [definition, setDefinition] = useState<DefinitionValues>(() =>
    connection === undefined ? {} : definitionValues(connection.definition),
  )
  const [readCredential, setReadCredential] = useState<CredentialValues>({})
  const [writeCredential, setWriteCredential] = useState<CredentialValues>({})
  const [writeChoice, setWriteChoice] = useState<WriteChoice>(connection?.hasWriteCredential ? 'keep' : 'none')
  const [confirmed, setConfirmed] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})

  const spec = engine === '' ? undefined : engineSpec(engine)
  const builtDefinition = spec === undefined ? {} : buildDefinition(spec, definition)
  const readSet = spec === undefined ? undefined : buildCredential(spec, readCredential, definition)
  const writeSet =
    writeChoice === 'set' && spec !== undefined ? (buildCredential(spec, writeCredential, definition) ?? {}) : undefined

  // Each envelope is bound to the engine and the exact definition, so changing either asks for the
  // credentials again. A definition value with no canonical form, such as a port that is not an integer, is a change
  // that the schema then refuses.
  const engineChanged = isEdit && engine !== storedEngine
  let definitionChanged = false
  if (connection !== undefined) {
    try {
      definitionChanged = canonicalDefinition(builtDefinition) !== canonicalDefinition(connection.definition)
    } catch (error) {
      if (!(error instanceof CanonicalJsonError)) throw error
      definitionChanged = true
    }
  }
  const rebinds = engineChanged || definitionChanged
  // A read credential is sent on create, on a rebind, and whenever the admin enters one; each needs the confirmation.
  const confirmationNeeded = !isEdit || rebinds || readSet !== undefined
  const submitBlocked = isPending || (confirmationNeeded && !confirmed)

  function changeDefinition(key: string, value: string | boolean) {
    setDefinition((current) => ({ ...current, [key]: value }))
  }

  function validateCreate(): { input: unknown; fieldErrors: FieldErrors } {
    const input = {
      engine,
      name,
      ...(environment === '' ? {} : { environment }),
      ...(groupName.trim() === '' ? {} : { groupName }),
      definition: builtDefinition,
      readCredential: readSet ?? {},
      ...(writeSet === undefined ? {} : { writeCredential: writeSet }),
      readOnlyConfirmed: confirmed,
    }
    const parsed = createDatabaseConnectionSchema.safeParse(input)
    return { input, fieldErrors: parsed.success ? {} : issuesToFieldErrors(parsed.error.issues) }
  }

  function validateUpdate(stored: ConnectionFormConnection): { input: unknown; fieldErrors: FieldErrors } {
    const input = {
      id: stored.id,
      name,
      environment: environment === '' ? null : environment,
      groupName: groupName.trim() === '' ? null : groupName,
      active,
      ...(engineChanged ? { engine } : {}),
      ...(rebinds ? { definition: builtDefinition } : {}),
      ...(readSet === undefined ? {} : { readCredential: readSet }),
      ...(writeSet === undefined ? {} : { writeCredential: writeSet }),
      ...(writeChoice === 'remove' ? { removeWriteCredential: true } : {}),
      ...(readSet === undefined ? {} : { readOnlyConfirmed: confirmed }),
    }
    const parsed = updateDatabaseConnectionSchema.safeParse(input)
    const schemaErrors = parsed.success ? {} : issuesToFieldErrors(parsed.error.issues)

    let engineErrors: FieldErrors = {}
    try {
      parseEngineFields(engine, { definition: builtDefinition, readCredential: readSet, writeCredential: writeSet }, stored.definition)
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error
      engineErrors = error.fieldErrors
    }

    const rebindErrors: FieldErrors = {}
    if (rebinds) {
      if (readSet === undefined) rebindErrors.readCredential = [REBIND_READ]
      if (stored.hasWriteCredential && writeChoice === 'keep') rebindErrors.writeCredential = [REBIND_WRITE]
    }
    return { input, fieldErrors: mergeFieldErrors(schemaErrors, engineErrors, rebindErrors) }
  }

  function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitBlocked) return
    const { input, fieldErrors } = connection === undefined ? validateCreate() : validateUpdate(connection)
    setErrors(fieldErrors)
    if (Object.keys(fieldErrors).length > 0) return

    startTransition(async () => {
      // The inputs passed the schemas of the actions above, which parse them again on the server.
      const result =
        connection === undefined
          ? await createDatabaseConnection(input as Parameters<typeof createDatabaseConnection>[0])
          : await updateDatabaseConnection(input as Parameters<typeof updateDatabaseConnection>[0])
      if (result.success) {
        toast.success(isEdit ? 'Connection updated' : 'Connection created')
        router.push('/connections')
      } else {
        setErrors(result.fieldErrors ?? {})
        toast.error(result.error)
      }
    })
  }

  // Field errors that no input shows, so that none is hidden.
  const shownKeys = new Set<string>([
    'name',
    'environment',
    'groupName',
    'engine',
    'readOnlyConfirmed',
    'readCredential',
    'writeCredential',
    'removeWriteCredential',
    ...(spec?.form.definition ?? []).map(({ key }) => `definition.${key}`),
    ...(spec?.form.credentials ?? []).flatMap(({ key }) => [`readCredential.${key}`, `writeCredential.${key}`]),
  ])
  const otherErrors = Object.entries(errors).filter(([key]) => !shownKeys.has(key))

  const writeOptions: { value: WriteChoice; label: string }[] = connection?.hasWriteCredential
    ? [
        { value: 'keep', label: 'Keep the stored write credential' },
        { value: 'set', label: 'Replace the write credential' },
        { value: 'remove', label: 'Remove the write credential' },
      ]
    : [
        { value: 'none', label: 'No write credential' },
        { value: 'set', label: 'Add a write credential' },
      ]

  return (
    <form onSubmit={onSubmit} className="max-w-2xl space-y-6" noValidate>
      <section className="space-y-4">
        <h3 className="text-sm font-semibold tracking-tight font-heading">Connection</h3>
        <TextField
          id="connection-name"
          label="Name"
          required
          value={name}
          onChange={setName}
          messages={errors.name}
        />
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <Label htmlFor="connection-environment">Environment</Label>
              <OptionalHint required={false} />
            </div>
            <select
              id="connection-environment"
              className={SELECT_CLASS}
              value={environment}
              onChange={(event) => setEnvironment(event.target.value)}
            >
              <option value="">None</option>
              {CONNECTION_ENVIRONMENTS.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            <FieldError messages={errors.environment} />
          </div>
          <TextField
            id="connection-group"
            label="Group"
            required={false}
            value={groupName}
            onChange={setGroupName}
            messages={errors.groupName}
          />
        </div>
        {isEdit && (
          <CheckboxField
            id="connection-active"
            label="Active: Studio serves the connection"
            checked={active}
            onChange={setActive}
            messages={errors.active}
          />
        )}
      </section>

      <div className="border-t border-border/50 dark:border-white/5" />

      <section className="space-y-4">
        <h3 className="text-sm font-semibold tracking-tight font-heading">Database</h3>
        <div className="space-y-2">
          <Label htmlFor="connection-engine">Engine</Label>
          <select
            id="connection-engine"
            className={SELECT_CLASS}
            value={engine}
            onChange={(event) => {
              const next = event.target.value
              if (!isEngineId(next)) throw new Error(`${next} is not an engine Platform offers`)
              setEngine(next)
            }}
          >
            {engine === '' && (
              <option value="" disabled>
                Choose an engine
              </option>
            )}
            {ENGINE_CHOICES.map(({ id, label }) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <FieldError messages={errors.engine} />
        </div>

        {spec?.form.definition
          .filter((formKey) => definitionKeyShown(spec, formKey, definition))
          .map((formKey) => (
            <CatalogField
              key={formKey.key}
              id={inputId('definition', formKey.key)}
              formKey={formKey}
              value={definition[formKey.key]}
              onChange={(value) => changeDefinition(formKey.key, value)}
              messages={errors[`definition.${formKey.key}`]}
            />
          ))}
      </section>

      <div className="border-t border-border/50 dark:border-white/5" />

      <section className="space-y-4">
        <h3 className="text-sm font-semibold tracking-tight font-heading">Credentials</h3>
        <p className="text-sm text-muted-foreground">
          Credentials are sealed to Studio&apos;s key and never shown again.
        </p>
        {isEdit && rebinds && (
          <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
            The engine or definition changed, so enter the read credential again, and give a new write credential or
            remove the stored one.
          </p>
        )}

        {spec?.guidance !== undefined && (
          <div className="space-y-2 rounded-md border border-border/60 bg-muted/30 p-4">
            <p className="text-sm font-medium">Least-privilege setup for {spec.label}</p>
            <p className="text-xs text-muted-foreground">
              Studio opens the connection with the read credential, so create it as a principal that can only read:
            </p>
            <pre data-testid="least-privilege-sql" className="overflow-x-auto rounded bg-background p-3 font-mono text-xs">
              {spec.guidance.statements}
            </pre>
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {spec.guidance.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}

        {spec !== undefined && (
          <CredentialFields
            legend="Read credential"
            idPrefix="read"
            spec={spec}
            definition={definition}
            values={readCredential}
            onChange={(key, value) => setReadCredential((current) => ({ ...current, [key]: value }))}
            errors={errors}
            errorKey="readCredential"
            hint={isEdit && !rebinds ? 'Leave empty to keep the stored read credential.' : undefined}
          />
        )}

        <div className="space-y-1">
          <div className="flex items-start gap-2">
            <input
              id="read-only-confirmed"
              type="checkbox"
              className={`mt-0.5 ${CHECKBOX_CLASS}`}
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <Label htmlFor="read-only-confirmed" className="font-normal leading-snug">
              {spec?.guidance === undefined
                ? 'I confirm that the read credential can only read.'
                : 'I confirm that the read credential can only read, as the statements above set it up.'}
            </Label>
          </div>
          <FieldError messages={errors.readOnlyConfirmed} />
        </div>

        <div className="space-y-2">
          <Label htmlFor="write-choice">Write credential</Label>
          <select
            id="write-choice"
            className={SELECT_CLASS}
            value={writeChoice}
            onChange={(event) => setWriteChoice(event.target.value as WriteChoice)}
          >
            {writeOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <p className="text-xs text-muted-foreground">Studio uses the write credential for users granted write access.</p>
          <FieldError messages={errors.writeCredential} />
          <FieldError messages={errors.removeWriteCredential} />
        </div>
        {writeChoice === 'set' && spec !== undefined && (
          <CredentialFields
            legend="New write credential"
            idPrefix="write"
            spec={spec}
            definition={definition}
            values={writeCredential}
            onChange={(key, value) => setWriteCredential((current) => ({ ...current, [key]: value }))}
            errors={errors}
            errorKey="writeCredential"
          />
        )}
      </section>

      {otherErrors.length > 0 && (
        <ul role="alert" className="space-y-1 text-xs text-destructive">
          {otherErrors.map(([key, messages]) => (
            <li key={key}>
              {key === '' ? messages.join(', ') : `${key}: ${messages.join(', ')}`}
            </li>
          ))}
        </ul>
      )}

      <div className="border-t border-border/50 dark:border-white/5" />

      <div className="flex gap-3">
        <Button type="submit" disabled={submitBlocked}>
          {isPending ? (isEdit ? 'Saving...' : 'Creating...') : isEdit ? 'Save changes' : 'Create connection'}
        </Button>
        <Button type="button" variant="outline" onClick={() => router.push('/connections')}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
