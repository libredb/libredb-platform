/**
 * The host rule of the engine catalog (GOVERNANCE.md, "Engine catalog"): whether a connection's `host` is a host in
 * the form its engine's open reads it in, so Platform refuses exactly the hosts Studio's admission skips at host.
 *
 * Each form is read as Studio reads it (`assertHostRule` in Studio's src/lib/db/open-check.ts): `bare` as
 * `validateBareHost`, `endpoint` as the provider SDK's `readHostEndpoint`, and `reading` as `readHostName` with the
 * host it names held to `validateHost`. Nothing here names an engine; the form and its data come from the catalog.
 *
 * It runs in the browser too, so the IPv6 reading is written out here rather than taken from node:net; host-rule.test.ts
 * holds it equal to node:net's `isIPv6` on every text without a zone.
 */
import type { HostForm } from '@/shared/lib/engine-catalog/catalog'

const MAX_HOSTNAME_LENGTH = 253
/** One DNS label: letters, digits, `-` and `_`, with no `-` at either end. */
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i
/** A last label a URL parser reads as a number, which would turn the name into an IPv4 address. */
const NUMERIC_LABEL = /^(?:\d+|0x[0-9a-f]*)$/i
/** A dotted quad with no leading zeros. */
const IPV4_PART = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)'
const IPV4 = new RegExp(`^(?:${IPV4_PART}\\.){3}${IPV4_PART}$`)
const IPV6_GROUP = /^[0-9a-f]{1,4}$/i
const PORT_DIGITS = /^\d{1,5}$/
/** Printable ASCII with no space. */
const PRINTABLE_ASCII = /^[\x21-\x7e]+$/
/** `scheme://authority` and the rest; the authority ends at the first `/`, `?` or `#`. */
const ENDPOINT_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)(.*)$/

function isHostname(host: string): boolean {
  const name = host.endsWith('.') ? host.slice(0, -1) : host
  if (name.length === 0 || name.length > MAX_HOSTNAME_LENGTH) return false
  const labels = name.split('.')
  return labels.every((label) => LABEL.test(label)) && !NUMERIC_LABEL.test(labels[labels.length - 1])
}

/** The 16-bit groups a run of `:`-separated groups stands for, an IPv4 tail counting two, or null if one is not a group. */
function groupCount(run: string, last: boolean): number | null {
  if (run === '') return 0
  const groups = run.split(':')
  let count = 0
  for (const [index, group] of groups.entries()) {
    if (IPV6_GROUP.test(group)) count += 1
    else if (last && index === groups.length - 1 && IPV4.test(group)) count += 2
    else return null
  }
  return count
}

/** Whether `address` is an IPv6 address written without brackets and without a zone. */
export function isIPv6Address(address: string): boolean {
  const halves = address.split('::')
  if (halves.length > 2) return false
  if (halves.length === 1) return groupCount(address, true) === 8
  const left = groupCount(halves[0], false)
  const right = groupCount(halves[1], true)
  return left !== null && right !== null && left + right <= 7
}

/** Whether `host` is a host name, an IPv4 address, or an IPv6 address with or without brackets and without a zone. */
function isHost(host: string): boolean {
  const address = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (!address.includes('%') && isIPv6Address(address)) return true
  return IPV4.test(host) || isHostname(host)
}

/** `host` with one `/` at its end left off, where text remains before it that does not itself end with `/`. */
function bareHostOf(host: string): string {
  if (!host.endsWith('/')) return host
  const name = host.slice(0, -1)
  return name === '' || name.endsWith('/') ? host : name
}

function isBareHost(host: string): boolean {
  const name = bareHostOf(host)
  return !name.includes('@') && isHost(name)
}

function isPort(text: string): boolean {
  if (!PORT_DIGITS.test(text)) return false
  const port = Number(text)
  return port >= 1 && port <= 65535
}

type EndpointSchemes = Extract<HostForm, { form: 'endpoint' }>['schemes']

/** Whether `text` is `scheme://host[:port][/path]` of a listed scheme, with no user name, query or fragment. */
function isEndpoint(text: string, schemes: EndpointSchemes): boolean {
  if (!PRINTABLE_ASCII.test(text)) return false
  const parts = ENDPOINT_URL.exec(text)
  if (parts === null) return false
  const [, scheme, authority, path] = parts
  const listed = schemes.find((candidate) => candidate.scheme === scheme.toLowerCase())
  if (listed === undefined) return false
  if (path !== '' && (!path.startsWith('/') || path.includes('?') || path.includes('#'))) return false
  if (authority.includes('@')) return false
  const colon = authority.indexOf(':')
  const hostEnd = authority.startsWith('[') ? authority.indexOf(']') + 1 : colon === -1 ? authority.length : colon
  if (!isHost(authority.slice(0, hostEnd))) return false
  const after = authority.slice(hostEnd)
  if (after === '') return listed.defaultPort !== undefined
  return after.startsWith(':') && isPort(after.slice(1))
}

type ReadingForms = Extract<HostForm, { form: 'reading' }>['forms']

/** The host the first form that reads `text`, trimmed and lower-cased, names, or null where no form reads it. */
function readHostName(forms: ReadingForms, text: string): string | null {
  const lower = text.trim().toLowerCase()
  for (const form of forms) {
    const pattern = new RegExp(form.pattern, form.flags)
    const match = pattern.exec(lower)
    if (match === null) continue
    const written = lower.replace(pattern, form.host)
    const after = lower.length - match.index - match[0].length
    return written.slice(match.index, written.length - after)
  }
  return null
}

/** Whether Studio's open takes `host` in `form`. */
export function hostRuleAccepts(form: HostForm, host: string): boolean {
  switch (form.form) {
    case 'bare':
      return isBareHost(host)
    case 'endpoint':
      return isEndpoint(host, form.schemes)
    case 'reading': {
      const name = readHostName(form.forms, host)
      return name !== null && isHost(name)
    }
  }
}
