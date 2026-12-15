import { isIPv6 } from 'node:net'
import { describe, expect, it } from 'vitest'
import { ENGINE_CATALOG, type HostForm } from '@/shared/lib/engine-catalog/catalog'
import { hostRuleAccepts, isIPv6Address } from './host-rule'

// The probe values are Studio's own (tests/unit/lib/governance/admission.test.ts and
// tests/unit/governance-engine-catalog.test.ts at the vendored commit), so Platform refuses the hosts Studio skips.

/** A host no connection's open reads as one host: a user name, a path, a port, a query, a fragment, a list, a space. */
const SMUGGLING_HOSTS = [
  'reader@db.example.internal',
  'db.example.internal/orders',
  'db.example.internal:5432',
  'db.example.internal?ssl=false',
  'db.example.internal#orders',
  'db-0.example.internal,db-1.example.internal',
  'db .example.internal',
  ' db.example.internal',
  'db.example.internal\n',
]

const BARE: HostForm = { form: 'bare' }
const ENDPOINT: HostForm = { form: 'endpoint', schemes: [{ scheme: 'acme.tcp', defaultPort: 4840 }] }
// The pattern as Studio publishes it, which escapes each `/` the package wrote bare.
const READING: HostForm = {
  form: 'reading',
  forms: [
    {
      pattern: new RegExp('^(?:https://)?([a-z0-9-]+)(?:\\.acme-cloud\\.example)?/?$').source,
      flags: '',
      host: '$1.acme-cloud.example',
    },
  ],
}

const accepted = (form: HostForm, hosts: readonly string[]) => hosts.map((host) => [host, hostRuleAccepts(form, host)])
const all = (hosts: readonly string[], value: boolean) => hosts.map((host) => [host, value])

describe('the bare host form', () => {
  it('refuses a host holding a user name, a path, a port, a query, a fragment, a list or whitespace', () => {
    expect(accepted(BARE, SMUGGLING_HOSTS)).toEqual(all(SMUGGLING_HOSTS, false))
  })

  it('accepts a host name, an IPv4 or IPv6 address, and a host with one slash at its end', () => {
    const hosts = ['db.example.internal', 'db_1', '10.0.0.7', '::1', '[fd00::7]', 'db.example.internal/', 'db.example.internal.']
    expect(accepted(BARE, hosts)).toEqual(all(hosts, true))
  })

  it('refuses what a URL parser would read as another address, an IPv6 zone, and malformed names', () => {
    const hosts = [
      '',
      '/',
      'db.example.internal//',
      '127.1',
      'db.0x7f',
      '010.0.0.1',
      '256.0.0.1',
      'fe80::1%eth0',
      '[fe80::1%eth0]',
      '-db',
      'db-',
      'db..internal',
      'x'.repeat(64),
      `${'a.'.repeat(126)}ab`,
      'dé.internal',
    ]
    expect(accepted(BARE, hosts)).toEqual(all(hosts, false))
  })
})

describe('the endpoint host form', () => {
  it('refuses any text that is no endpoint URL of a listed scheme', () => {
    const hosts = [
      'plc.example.internal',
      'other://plc.example.internal:4840',
      'acme.tcp://reader@plc.example.internal:4840',
      'acme.tcp://plc.example.internal:4840?x=1',
      'acme.tcp://plc.example.internal:4840 ',
      'acme.tcp://plc.example.internal:0',
      'acme.tcp://plc.example.internal:65536',
      'acme.tcp://plc.example.internal:',
      'acme.tcp://plc.example.internal#x',
      'acme.tcp://',
      'acme.tcp://[::1',
    ]
    expect(accepted(ENDPOINT, hosts)).toEqual(all(hosts, false))
  })

  it('accepts an endpoint URL of a listed scheme, its port and path optional where the scheme has a default port', () => {
    const hosts = [
      'acme.tcp://plc.example.internal:4840',
      'acme.tcp://plc.example.internal/line-1',
      'ACME.TCP://plc.example.internal',
      'acme.tcp://[::1]:4841/a/../b',
    ]
    expect(accepted(ENDPOINT, hosts)).toEqual(all(hosts, true))
  })

  it('requires the port of a scheme that states no default port', () => {
    const form: HostForm = { form: 'endpoint', schemes: [{ scheme: 'acme.tcp' }] }
    expect(accepted(form, ['acme.tcp://plc.example.internal', 'acme.tcp://plc.example.internal:1'])).toEqual([
      ['acme.tcp://plc.example.internal', false],
      ['acme.tcp://plc.example.internal:1', true],
    ])
  })
})

describe('the reading host form', () => {
  it('refuses a text no form reads into a host', () => {
    const hosts = ['reader@myorg-myacct', 'myorg-myacct/orders', 'myorg_myacct', 'myorg-myacct:443', '']
    expect(accepted(READING, hosts)).toEqual(all(hosts, false))
  })

  it('accepts a text a form reads, trimmed and lower-cased, into a host', () => {
    const hosts = ['myorg-myacct', 'https://myorg-myacct.acme-cloud.example/', ' MyOrg-MyAcct ']
    expect(accepted(READING, hosts)).toEqual(all(hosts, true))
  })

  it('refuses a text whose form writes no valid host', () => {
    const form: HostForm = { form: 'reading', forms: [{ pattern: '^([a-z-]+)$', flags: '', host: '$1' }] }
    expect(accepted(form, ['-db', 'db'])).toEqual([
      ['-db', false],
      ['db', true],
    ])
  })
})

describe('the host rules of the vendored catalog', () => {
  it('names a form for the host of every governable engine that takes one, and each form refuses the smuggling hosts', () => {
    let checked = 0
    for (const entry of ENGINE_CATALOG.filter(({ governable }) => governable)) {
      const host = entry.definition.find(({ path }) => path === 'host')
      if (host === undefined) continue
      const form = host.rules?.host
      expect([entry.id, form?.form !== undefined]).toEqual([entry.id, true])
      if (form === undefined) continue
      const scheme = form.form === 'endpoint' ? `${form.schemes[0].scheme}://` : ''
      // An endpoint URL carries its own port and path after its host; a name of the engine's own is read trimmed.
      const refused =
        form.form === 'endpoint'
          ? SMUGGLING_HOSTS.filter((value) => !/^db\.example\.internal[:/]/.test(value))
          : form.form === 'reading'
            ? SMUGGLING_HOSTS.filter((value) => value.trim() === value)
            : SMUGGLING_HOSTS
      for (const value of refused) {
        expect([entry.id, value, hostRuleAccepts(form, `${scheme}${value}`)]).toEqual([entry.id, value, false])
      }
      checked += 1
    }
    expect(checked).toBe(39)
  })
})

describe('the IPv6 reading', () => {
  // Texts built from groups, `::` and an IPv4 tail, and random texts of the characters an address holds.
  function corpus(): string[] {
    const texts = ['::', '::1', '1::', ':1::', ':::1', '1::2::3', '::ffff:1.2.3.4', '::ffff:01.2.3.4', '1:2:3:4:5:6:7::']
    let seed = 7
    const next = (limit: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed % limit
    }
    const groups = ['0', '1', 'ab', '0db8', 'ffff', 'FFFF']
    const faults = ['12345', 'g', '']
    const group = () => (next(20) === 0 ? faults[next(faults.length)] : groups[next(groups.length)])
    for (let index = 0; index < 4000; index += 1) {
      const parts = Array.from({ length: 1 + next(9) }, group)
      if (next(2) === 0 && parts.length > 0) parts.splice(next(parts.length), 0, '')
      let text = parts.join(':')
      if (next(4) === 0) text += `${next(2) === 0 ? ':' : ''}1.2.3.${next(300)}`
      texts.push(text)
    }
    const alphabet = '0123456789abcdefg:.'
    for (let index = 0; index < 4000; index += 1) {
      texts.push(Array.from({ length: next(16) }, () => alphabet[next(alphabet.length)]).join(''))
    }
    return texts
  }

  it('reads every text without a zone as node:net does', () => {
    const texts = corpus()
    const differing = texts.filter((text) => isIPv6Address(text) !== isIPv6(text))
    expect(differing).toEqual([])
    expect(texts.filter((text) => isIPv6(text)).length).toBeGreaterThan(200)
  })
})
