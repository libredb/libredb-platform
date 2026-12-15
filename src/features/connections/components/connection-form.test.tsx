import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const push = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }))
vi.mock('../actions/create-database-connection', () => ({ createDatabaseConnection: vi.fn() }))
vi.mock('../actions/update-database-connection', () => ({ updateDatabaseConnection: vi.fn() }))
vi.mock('sonner', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { toast } from 'sonner'
import { LicenseLimitError } from '@/shared/lib/errors'
import { ConnectionForm, type ConnectionFormConnection } from './connection-form'
import { createDatabaseConnection } from '../actions/create-database-connection'
import { updateDatabaseConnection } from '../actions/update-database-connection'
import { ENGINE_CATALOG } from '@/shared/lib/engine-catalog/catalog'
import { ENGINE_IDS, engineSpec } from '../lib/engines'
import { LEAST_PRIVILEGE_GUIDANCE } from '../lib/least-privilege-guidance'

// The labels the catalog gives the keys of postgres, which the form draws as they are.
const HOST = 'Host & Instance'
const DATABASE = 'Database Name'
const USER = 'Username'

const STORED: ConnectionFormConnection = {
  id: '0192f0c4-0000-7000-8000-0000000000aa',
  name: 'Orders',
  engine: 'postgres',
  environment: 'production',
  groupName: 'Sales',
  definition: { host: 'db.internal', port: 5432, database: 'orders', ssl: { mode: 'verify-full' } },
  active: true,
  hasWriteCredential: true,
}

function group(name: string): HTMLElement {
  return screen.getByRole('group', { name })
}

function submitButton(): HTMLButtonElement {
  return screen.getByRole('button', { name: /^(Create connection|Save changes)$/ }) as HTMLButtonElement
}

afterEach(() => {
  vi.clearAllMocks()
})

describe('ConnectionForm', () => {
  it('never renders a stored credential', () => {
    // A connection object that carries more than the form takes, as a careless caller might pass it.
    const leaky = {
      ...STORED,
      readSecret: 'lsb1.STORED-READ-ENVELOPE',
      writeSecret: 'lsb1.STORED-WRITE-ENVELOPE',
      user: 'stored_user',
      password: 'stored-password',
    } as ConnectionFormConnection
    const { container } = render(<ConnectionForm connection={leaky} />)

    const read = group('Read credential')
    expect((within(read).getByLabelText(USER) as HTMLInputElement).value).toBe('')
    expect((within(read).getByLabelText('Password') as HTMLInputElement).value).toBe('')
    for (const input of container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')) {
      expect(input.value).not.toMatch(/stored|lsb1\./)
    }
    expect(container.innerHTML).not.toMatch(/STORED-READ-ENVELOPE|STORED-WRITE-ENVELOPE|stored_user|stored-password/)
    // The stored definition is shown, since it holds no secret.
    expect((screen.getByLabelText(HOST) as HTMLInputElement).value).toBe('db.internal')
  })

  it('asks for credentials again when the definition changes', async () => {
    const user = userEvent.setup()
    vi.mocked(updateDatabaseConnection).mockResolvedValue({ success: true, data: { id: STORED.id } })
    render(<ConnectionForm connection={STORED} />)

    // Unchanged, the stored credentials stay: no credential is asked for.
    expect(screen.queryByText(/enter the read credential again/i)).toBeNull()

    await user.clear(screen.getByLabelText(HOST))
    await user.type(screen.getByLabelText(HOST), 'db2.internal')
    expect(screen.getByText(/enter the read credential again/i)).toBeInTheDocument()

    await user.click(screen.getByLabelText(/I confirm that the read credential can only read/))
    await user.click(submitButton())
    expect(updateDatabaseConnection).not.toHaveBeenCalled()
    expect(within(group('Read credential')).getByText('A changed engine or definition needs the read credential again')).toBeInTheDocument()
    expect(screen.getByText('A changed engine or definition needs the write credential again, or its removal')).toBeInTheDocument()

    const read = group('Read credential')
    await user.type(within(read).getByLabelText(USER), 'libredb_read')
    await user.type(within(read).getByLabelText('Password'), 'read-secret')
    await user.selectOptions(screen.getByLabelText('Write credential'), 'remove')
    await user.click(submitButton())

    await waitFor(() => expect(updateDatabaseConnection).toHaveBeenCalledTimes(1))
    expect(vi.mocked(updateDatabaseConnection).mock.calls[0][0]).toEqual({
      id: STORED.id,
      name: 'Orders',
      environment: 'production',
      groupName: 'Sales',
      active: true,
      definition: { host: 'db2.internal', port: 5432, database: 'orders', ssl: { mode: 'verify-full' } },
      readCredential: { user: 'libredb_read', password: 'read-secret' },
      removeWriteCredential: true,
      readOnlyConfirmed: true,
    })
  })

  it("shows the engine's least-privilege SQL and blocks submit until it is confirmed", async () => {
    const user = userEvent.setup()
    vi.mocked(createDatabaseConnection).mockResolvedValue({ success: true, data: { id: 'new-id' } })
    render(<ConnectionForm />)

    for (const [engine, guidance] of Object.entries(LEAST_PRIVILEGE_GUIDANCE)) {
      await user.selectOptions(screen.getByLabelText('Engine'), engine)
      expect(screen.getByTestId('least-privilege-sql').textContent).toBe(guidance!.statements)
      for (const note of guidance!.notes) expect(screen.getByText(note)).toBeInTheDocument()
    }
    await user.selectOptions(screen.getByLabelText('Engine'), 'postgres')

    await user.type(screen.getByLabelText('Name'), 'Orders')
    await user.type(screen.getByLabelText(HOST), 'db.internal')
    await user.type(screen.getByLabelText(DATABASE), 'orders')
    const read = group('Read credential')
    await user.type(within(read).getByLabelText(USER), 'libredb_read')
    await user.type(within(read).getByLabelText('Password'), 'read-secret')

    expect(submitButton().disabled).toBe(true)
    await user.click(submitButton())
    expect(createDatabaseConnection).not.toHaveBeenCalled()

    await user.click(screen.getByLabelText(/I confirm that the read credential can only read/))
    expect(submitButton().disabled).toBe(false)
    await user.click(submitButton())

    await waitFor(() => expect(createDatabaseConnection).toHaveBeenCalledTimes(1))
    expect(vi.mocked(createDatabaseConnection).mock.calls[0][0]).toEqual({
      engine: 'postgres',
      name: 'Orders',
      definition: { host: 'db.internal', database: 'orders' },
      readCredential: { user: 'libredb_read', password: 'read-secret' },
      readOnlyConfirmed: true,
    })
    await waitFor(() => expect(push).toHaveBeenCalledWith('/connections'))
  })

  it.each(['LICENSE_USER_SEATS', 'LICENSE_EXPIRED', 'LICENSE_INVALID'] as const)(
    'shows the exact text of the %s refusal of a new connection and stays on the form',
    async (code) => {
      // safeAction answers a write that the license refuses with the message of its LicenseLimitError, as
      // create-database-connection.test.ts shows.
      const refusal = new LicenseLimitError(code).message
      vi.mocked(createDatabaseConnection).mockResolvedValue({ success: false, error: refusal })
      const user = userEvent.setup()
      render(<ConnectionForm />)

      await user.selectOptions(screen.getByLabelText('Engine'), 'postgres')
      await user.type(screen.getByLabelText('Name'), 'Orders')
      await user.type(screen.getByLabelText(HOST), 'db.internal')
      await user.type(screen.getByLabelText(DATABASE), 'orders')
      const read = group('Read credential')
      await user.type(within(read).getByLabelText(USER), 'libredb_read')
      await user.type(within(read).getByLabelText('Password'), 'read-secret')
      await user.click(screen.getByLabelText(/I confirm that the read credential can only read/))
      await user.click(submitButton())

      await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(refusal))
      expect(createDatabaseConnection).toHaveBeenCalledTimes(1)
      expect(toast.success).not.toHaveBeenCalled()
      expect(push).not.toHaveBeenCalled()
    },
  )

  it("offers every engine the catalog governs, by display name, and only each engine's TLS modes", async () => {
    const user = userEvent.setup()
    render(<ConnectionForm />)

    const picker = screen.getByLabelText('Engine') as HTMLSelectElement
    // No engine is chosen until the admin picks one.
    expect(picker.value).toBe('')
    const offered = [...picker.options].filter((option) => !option.disabled)
    expect(offered.map((option) => option.value).sort()).toEqual([...ENGINE_IDS].sort())
    const labels = offered.map((option) => option.textContent ?? '')
    expect(labels).toEqual([...labels].sort((a, b) => a.localeCompare(b)))
    for (const id of ['sqlite', 'duckdb', 'libredb']) expect(offered.map((option) => option.value)).not.toContain(id)

    for (const entry of ENGINE_CATALOG.filter((candidate) => candidate.governable)) {
      await user.selectOptions(picker, entry.id)
      const mode = screen.queryByLabelText('SSL Mode') as HTMLSelectElement | null
      if (entry.tlsModes.length === 0) {
        expect(mode, entry.id).toBeNull()
        continue
      }
      // The empty choice leaves ssl out of the definition.
      expect(mode!.options[0].value, entry.id).toBe('')
      expect([...mode!.options].slice(1).map((option) => option.value), entry.id).toEqual(entry.tlsModes)
    }
  })

  it('draws each control kind of the catalog, and a key the engine reads only under another value only then', async () => {
    const user = userEvent.setup()
    render(<ConnectionForm />)
    await user.selectOptions(screen.getByLabelText('Engine'), 'redis')

    // A select with a default offers it as the empty choice, which stores nothing.
    const topology = screen.getByLabelText('Deployment') as HTMLSelectElement
    expect(topology.options[0].textContent).toBe('Default (Standalone)')
    expect((screen.getByLabelText('Port') as HTMLInputElement).type).toBe('number')
    expect((screen.getByLabelText('Port') as HTMLInputElement).placeholder).toBe('6379')
    expect((screen.getByLabelText('Skip object scan') as HTMLInputElement).type).toBe('checkbox')
    const read = group('Read credential')
    expect((within(read).getByLabelText('Password') as HTMLInputElement).type).toBe('password')
    expect(within(read).getByLabelText('Client Certificate (PEM)').tagName).toBe('TEXTAREA')
    expect(screen.getByLabelText(HOST)).toBeInTheDocument()
    expect(screen.queryByLabelText('Master name')).toBeNull()
    expect(within(read).queryByLabelText('Sentinel password')).toBeNull()

    await user.selectOptions(topology, 'sentinel')
    expect(screen.queryByLabelText(HOST)).toBeNull()
    expect(screen.getByLabelText('Master name')).toBeInTheDocument()
    expect(within(group('Read credential')).getByLabelText('Sentinel password')).toBeInTheDocument()

    // The CA certificate is drawn once a TLS mode is chosen.
    expect(screen.queryByLabelText('CA Certificate (PEM)')).toBeNull()
    await user.selectOptions(screen.getByLabelText('SSL Mode'), 'verify-full')
    expect(screen.getByLabelText('CA Certificate (PEM)').tagName).toBe('TEXTAREA')

    // A connection string is never offered, since it would carry an address past the host the definition binds.
    await user.selectOptions(screen.getByLabelText('Engine'), 'postgres')
    expect(within(group('Read credential')).queryByLabelText('Connection URI')).toBeNull()
  })

  it('creates a redis sentinel connection with the keys it draws only, and its sentinel password in the credential', async () => {
    const user = userEvent.setup()
    vi.mocked(createDatabaseConnection).mockResolvedValue({ success: true, data: { id: 'new-id' } })
    render(<ConnectionForm />)

    await user.selectOptions(screen.getByLabelText('Engine'), 'redis')
    await user.type(screen.getByLabelText('Name'), 'Cache')
    // A host typed under the standalone topology is not sent once the sentinel topology hides it.
    await user.type(screen.getByLabelText(HOST), 'cache.internal')
    await user.selectOptions(screen.getByLabelText('Deployment'), 'sentinel')
    await user.type(screen.getByLabelText('Master name'), 'mymaster')
    await user.type(screen.getByLabelText('Sentinel nodes'), 'sentinel-0:26379')
    const read = group('Read credential')
    await user.type(within(read).getByLabelText(USER), 'reader')
    await user.type(within(read).getByLabelText('Password'), 'read-secret')
    await user.type(within(read).getByLabelText('Sentinel password'), 'sentinel-secret')
    await user.click(screen.getByLabelText(/I confirm that the read credential can only read/))
    await user.click(submitButton())

    await waitFor(() => expect(createDatabaseConnection).toHaveBeenCalledTimes(1))
    expect(vi.mocked(createDatabaseConnection).mock.calls[0][0]).toEqual({
      engine: 'redis',
      name: 'Cache',
      definition: { topology: 'sentinel', masterName: 'mymaster', sentinelNodes: 'sentinel-0:26379' },
      readCredential: { user: 'reader', password: 'read-secret', sentinelPassword: 'sentinel-secret' },
      readOnlyConfirmed: true,
    })
  })

  it('an engine without guidance shows none and still needs the read-only confirmation', async () => {
    const user = userEvent.setup()
    vi.mocked(createDatabaseConnection).mockResolvedValue({ success: true, data: { id: 'new-id' } })
    render(<ConnectionForm />)

    await user.selectOptions(screen.getByLabelText('Engine'), 'clickhouse')
    expect(engineSpec('clickhouse').guidance).toBeUndefined()
    expect(screen.queryByTestId('least-privilege-sql')).toBeNull()
    await user.type(screen.getByLabelText('Name'), 'Events')
    await user.type(screen.getByLabelText(HOST), 'ch.internal')
    await user.type(within(group('Read credential')).getByLabelText(USER), 'reader')

    expect(submitButton().disabled).toBe(true)
    await user.click(screen.getByLabelText('I confirm that the read credential can only read.'))
    await user.click(submitButton())

    await waitFor(() => expect(createDatabaseConnection).toHaveBeenCalledTimes(1))
    expect(vi.mocked(createDatabaseConnection).mock.calls[0][0]).toEqual({
      engine: 'clickhouse',
      name: 'Events',
      definition: { host: 'ch.internal' },
      readCredential: { user: 'reader' },
      readOnlyConfirmed: true,
    })
  })

  it('opening and saving a stored redis row without a change keeps its definition, so nothing is sealed again', async () => {
    const user = userEvent.setup()
    vi.mocked(updateDatabaseConnection).mockResolvedValue({ success: true, data: { id: STORED.id } })
    const stored = { ...STORED, engine: 'redis', definition: { host: 'redis.acme.internal', port: 6379, database: '0' } }
    render(<ConnectionForm connection={stored} />)

    await user.click(submitButton())
    await waitFor(() => expect(updateDatabaseConnection).toHaveBeenCalledTimes(1))
    const sent = vi.mocked(updateDatabaseConnection).mock.calls[0][0]
    expect(sent).not.toHaveProperty('definition')
    expect(sent).not.toHaveProperty('readCredential')
  })
})
