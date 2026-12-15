/**
 * Checks Platform keeps on a key until the vendored Studio catalog publishes a rule for the same key, in the shape of
 * the rules a catalog entry carries (`KeyRules`), so engines.ts applies them with the same code as a published rule.
 *
 * They are what the hand-written schemas of the six engines Platform offered before the catalog refused and the pinned
 * catalog does not: Studio may admit such a value, or refuse it only at connect. engines.test.ts fails once the catalog
 * publishes a rule for a key named here, so each entry goes as soon as Studio states the rule itself.
 *
 * This is data keyed by engine id, never a branch in code; with the least-privilege guidance it is the only place a
 * Platform source names an engine.
 */
import type { KeyRules } from '@/shared/lib/engine-catalog/catalog'

/**
 * Rules on a definition key of every engine that lists it. Studio writes the host into the URL it builds for several
 * engines, so a host is a DNS name or an IPv4 address, and nothing that could carry a port, a user, a path, a second
 * host, URL options or a fragment.
 */
export const INTERIM_PATH_RULES: Readonly<Record<string, KeyRules>> = {
  host: { required: false, pattern: { source: '^[A-Za-z0-9_.-]+$', flags: '' }, maxLength: 253 },
}

const SQL_DATABASE: KeyRules = { required: true, maxLength: 128 }
// A MongoDB database name goes into the path of the URL Studio builds, so it holds no URL syntax.
const MONGODB_DATABASE: KeyRules = { required: false, pattern: { source: '^[A-Za-z0-9_-]+$', flags: '' }, maxLength: 63 }
const HOST: KeyRules = { required: true }
// The login of a principal, which the read-only confirmation is about.
const LOGIN: Readonly<Record<string, KeyRules>> = {
  user: { required: true, maxLength: 512 },
  password: { required: true, maxLength: 4096 },
}

/** Rules on a key of one engine, by engine id and then by definition path or credential key. */
export const INTERIM_ENGINE_RULES: Readonly<Record<string, Readonly<Record<string, KeyRules>>>> = {
  postgres: { host: HOST, database: { required: true, maxLength: 128 }, ...LOGIN },
  mysql: { host: HOST, database: SQL_DATABASE, ...LOGIN },
  // Studio's SQL Server provider refuses a connection without a database.
  mssql: {
    host: HOST,
    database: SQL_DATABASE,
    instanceName: { required: false, pattern: { source: '^[A-Za-z_#][A-Za-z0-9_$#]{0,15}$', flags: '' } },
    ...LOGIN,
  },
  // Oracle's Easy Connect string ends with the service name; without one Studio would fall back to the service ORCL.
  oracle: {
    host: HOST,
    serviceName: { required: true, pattern: { source: '^[A-Za-z0-9_.$#-]+$', flags: '' }, maxLength: 128 },
    ...LOGIN,
  },
  mongodb: { host: HOST, database: MONGODB_DATABASE, authSource: MONGODB_DATABASE, ...LOGIN },
  // Redis selects a numbered database, and Studio refuses any other value.
  redis: { host: HOST, database: { required: false, pattern: { source: '^(0|[1-9][0-9]{0,4})$', flags: '' } }, ...LOGIN },
}
