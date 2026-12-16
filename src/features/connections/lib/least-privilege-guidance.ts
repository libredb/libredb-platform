/**
 * How to create a principal that can only read, for the engines Platform has statements for, shown above the
 * confirmation the admin must give for the read credential. An engine without an entry shows none, and the
 * confirmation stays required for it.
 *
 * This is data keyed by engine id, never a branch in code, and the only place a Platform source names an engine. The
 * guidance moves into the provider packages later, on demand.
 */

/** Statements and notes on a least-privilege principal of one engine. */
export interface LeastPrivilegeGuidance {
  /** Statements in the engine's own language, with placeholders in angle brackets. */
  readonly statements: string
  /** What the statements cannot express, such as an engine that has no connection limit per principal. */
  readonly notes: readonly string[]
}

const CONNECTION_LIMIT_NOTE =
  'Set <limit> to provider.poolMaxPerUser plus 2 (5 by default) times the number of users granted the connection: the 2 are for the object tree, monitoring and health reads. Give the write login a connection limit of its own.'

export const LEAST_PRIVILEGE_GUIDANCE: Readonly<Partial<Record<string, LeastPrivilegeGuidance>>> = {
  postgres: {
    statements: [
      "CREATE ROLE libredb_read LOGIN PASSWORD '<password>' CONNECTION LIMIT <limit>;",
      'GRANT CONNECT ON DATABASE <database> TO libredb_read;',
      'GRANT USAGE ON SCHEMA <schema> TO libredb_read;',
      'GRANT SELECT ON ALL TABLES IN SCHEMA <schema> TO libredb_read;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA <schema> GRANT SELECT ON TABLES TO libredb_read;',
      '-- PostgreSQL 14 and older let every role create objects in schema public.',
      'REVOKE CREATE ON SCHEMA public FROM PUBLIC;',
    ].join('\n'),
    notes: [
      'Never make libredb_read the owner of an object or a member of pg_write_all_data, either of which lets it write.',
      'ALTER DEFAULT PRIVILEGES covers the tables created later by the role that runs it, so run it as each role that creates tables in the schema.',
      CONNECTION_LIMIT_NOTE,
    ],
  },
  mysql: {
    statements: [
      "CREATE USER 'libredb_read'@'%' IDENTIFIED BY '<password>' WITH MAX_USER_CONNECTIONS <limit>;",
      "GRANT SELECT, SHOW VIEW ON <database>.* TO 'libredb_read'@'%';",
    ].join('\n'),
    notes: [
      'Replace % with the address Studio connects from, and grant libredb_read no global privilege.',
      CONNECTION_LIMIT_NOTE,
    ],
  },
  mssql: {
    statements: [
      "CREATE LOGIN libredb_read WITH PASSWORD = '<password>';",
      'USE <database>;',
      'CREATE USER libredb_read FOR LOGIN libredb_read;',
      'ALTER ROLE db_datareader ADD MEMBER libredb_read;',
    ].join('\n'),
    notes: [
      'SQL Server has no connection limit per login: limit the sessions of libredb_read with a logon trigger, or limit the users granted the connection.',
      CONNECTION_LIMIT_NOTE,
    ],
  },
  oracle: {
    statements: [
      'CREATE PROFILE libredb_read_profile LIMIT SESSIONS_PER_USER <limit>;',
      'CREATE USER libredb_read IDENTIFIED BY "<password>" PROFILE libredb_read_profile;',
      'GRANT CREATE SESSION TO libredb_read;',
      'GRANT READ ON <schema>.<table> TO libredb_read;',
    ].join('\n'),
    notes: [
      'Grant READ on each table or view the users may query, and never a system privilege such as SELECT ANY TABLE.',
      'SESSIONS_PER_USER applies only while the initialization parameter RESOURCE_LIMIT is TRUE.',
      CONNECTION_LIMIT_NOTE,
    ],
  },
  mongodb: {
    statements: [
      'use admin',
      'db.createUser({',
      '  user: "libredb_read",',
      '  pwd: "<password>",',
      '  roles: [{ role: "read", db: "<database>" }]',
      '})',
    ].join('\n'),
    notes: [
      'Set authSource to admin in the definition, the database the user is created in.',
      'MongoDB has no connection limit per user: net.maxIncomingConnections limits the connections of the whole server.',
    ],
  },
  redis: {
    statements: 'ACL SETUSER libredb_read on ><password> ~* -@all +@read +ping +info',
    notes: [
      'Add +select when the definition names a database other than 0.',
      'Redis has no connection limit per user: maxclients limits the connections of the whole server.',
    ],
  },
}
