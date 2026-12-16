// The restore commands of the Docker runbook and of the Kubernetes guide, run as they stand against a managed
// PostgreSQL of the pinned image, whose database a later release has changed since the backup: Studio 2.x added tables
// to its schema, which the archive of the backup does not name. docker and kubectl are shims that reach the test's
// server, as its superuser for PostgreSQL and as an unprivileged user for Platform, whose attachments the same guides
// archive. It publishes no port. LIBREDB_IT_PREFIX names the container (default libredb-it-restore).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { embeddedRelease } from "../../../src/cli/release";
import { imageReference } from "../../../src/release/images";
import { generateSecret } from "../../../src/secrets/generate";

const PREFIX = process.env.LIBREDB_IT_PREFIX ?? "libredb-it-restore";
const SERVER = `${PREFIX}-pg`;
const IMAGE = imageReference(embeddedRelease().images.postgres, undefined);
const REPOSITORY = join(import.meta.dir, "../../../..");
const scratch = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
const shims = join(scratch, "bin");
const backup = join(scratch, "backup");
const docker = Bun.which("docker") ?? "docker";

function run(command: readonly string[], options: { stdin?: string | Buffer; env?: Record<string, string> } = {}) {
  const result = Bun.spawnSync([...command], {
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
    env: { ...process.env, ...options.env },
  });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function sql(database: string, script: string): string {
  const result = run([docker, "exec", "-i", SERVER, "psql", "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], { stdin: script });
  if (result.code !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

/** The one fenced sh block of a guide that holds the text, without its list indentation. */
function block(path: string, text: string): string {
  const guide = readFileSync(join(REPOSITORY, path), "utf8");
  const blocks = [...guide.matchAll(/^( *)```sh\n([\s\S]*?)^ *```$/gm)].map(([, indent = "", body = ""]) => body.replaceAll(new RegExp(`^${indent}`, "gm"), ""));
  const found = blocks.filter((body) => body.includes(text));
  if (found.length !== 1) throw new Error(`${path} has ${found.length} blocks with ${text}`);
  return found[0] as string;
}

const SCHEMAS = ["platform", "bridge", "studio"];

beforeAll(async () => {
  mkdirSync(shims);
  mkdirSync(backup);
  const shim = (name: string, lines: string[]) => {
    writeFileSync(join(shims, name), ["#!/bin/sh", ...lines, ""].join("\n"));
    chmodSync(join(shims, name), 0o755);
  };
  const asPlatform = 'case "$1" in *libredb-platform*) flags="$flags --user postgres" ;; esac';
  // docker exec [-i] libredb-postgres-1 ..., on the test's server.
  shim("docker", ['[ "$1" = exec ] || exit 0', "shift; flags=", '[ "$1" = -i ] && { flags=-i; shift; }', asPlatform, `shift; exec ${docker} exec $flags ${SERVER} "$@"`]);
  // kubectl -n libredb exec [-i] libredb-postgres-0 -- ...; scale and wait have nothing to do here.
  shim("kubectl", ['[ "$3" = exec ] || exit 0', "shift 3; flags=", '[ "$1" = -i ] && { flags=-i; shift; }', asPlatform, `shift 2; exec ${docker} exec $flags ${SERVER} "$@"`]);
  shim("tar", ["exit 0"]);
  run([docker, "rm", "--force", "--volumes", SERVER]);
  const started = run([docker, "run", "--detach", "--name", SERVER, "--memory", "1g", "--env", "POSTGRES_PASSWORD", "--tmpfs", "/var/lib/postgresql", IMAGE], {
    env: { POSTGRES_PASSWORD: generateSecret() },
  });
  if (started.code !== 0) throw new Error(started.stderr);
  for (let attempt = 0; run([docker, "exec", SERVER, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"]).code !== 0; attempt += 1) {
    if (attempt > 60) throw new Error("PostgreSQL did not start");
    await Bun.sleep(500);
  }
  sql("postgres", "CREATE ROLE libredb_owner; CREATE ROLE libredb_studio; CREATE ROLE libredb_platform;");
}, 120_000);

afterAll(() => {
  run([docker, "rm", "--force", "--volumes", SERVER]);
  rmSync(scratch, { recursive: true, force: true });
});

describe.each(["installer/docs/runbooks/restore.md", "docs/deploy/install-kubernetes.md"])("the restore of %s", (guide) => {
  /** Creates both databases as the release of the backup left them and takes the dumps. */
  function backUp() {
    for (const db of ["libredb", "keycloak"]) sql("postgres", `DROP DATABASE IF EXISTS ${db};\nCREATE DATABASE ${db};`);
    sql(
      "libredb",
      `ALTER ROLE libredb_studio IN DATABASE libredb SET search_path = studio;
       CREATE SCHEMA platform AUTHORIZATION libredb_owner; CREATE SCHEMA bridge AUTHORIZATION libredb_owner; CREATE SCHEMA studio AUTHORIZATION libredb_studio;
       GRANT USAGE ON SCHEMA bridge TO libredb_platform;
       CREATE TABLE platform.users (name text PRIMARY KEY); INSERT INTO platform.users VALUES ('before');
       CREATE VIEW bridge.users_v1 AS SELECT name FROM platform.users; GRANT SELECT ON bridge.users_v1 TO libredb_platform;
       CREATE VIEW public.site_view AS SELECT name FROM bridge.users_v1;
       CREATE TABLE studio.user_storage (data text); ALTER TABLE studio.user_storage OWNER TO libredb_studio; INSERT INTO studio.user_storage VALUES ('v1');`,
    );
    sql("keycloak", "CREATE TABLE realm (name text); INSERT INTO realm VALUES ('libredb');");
    for (const db of ["libredb", "keycloak"]) {
      const dumped = Bun.spawnSync([docker, "exec", SERVER, "pg_dump", "-U", "postgres", "-Fc", "-d", db]);
      writeFileSync(join(backup, `${db}.dump`), dumped.stdout);
    }
  }

  const restore = () => run(["bash", "-c", `set -eu\n${block(guide, "pg_restore")}`], { env: { PATH: `${shims}:${process.env.PATH}`, BACKUP: backup } });

  // A volume of its own belongs to root, and an ext4 one holds root's lost+found, which Platform's user cannot read.
  test.each([["an attachment", "support/t1/log.txt"], ["no attachment", undefined]])("archives and puts back a volume with %s", (_, file) => {
    const inVolume = (script: string, user = "postgres") => {
      const result = run([docker, "exec", "--user", user, SERVER, "sh", "-euc", script]);
      if (result.code !== 0) throw new Error(result.stderr);
      return result.stdout;
    };
    inVolume("rm -rf /app && mkdir -p /app/uploads/lost+found && chmod 0700 /app/uploads/lost+found && chmod 1777 /app/uploads", "root");
    if (file !== undefined) inVolume(`mkdir -p "$(dirname /app/uploads/${file})" && echo attachment > /app/uploads/${file}`);
    const env = { PATH: `${shims}:${process.env.PATH}`, BACKUP: backup };
    const archive = block(guide, "pg_dump").split("\n").find((line) => line.includes("/app/uploads"));
    expect(run(["bash", "-euc", archive ?? "exit 9"], { env })).toEqual({ code: 0, stdout: "", stderr: "" });
    inVolume("rm -rf /app/uploads/support");
    expect(run(["bash", "-euc", block(guide, "/app/uploads -xzf")], { env })).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(inVolume("cd /app/uploads && find . -type f", "root")).toBe(file === undefined ? "" : `./${file}\n`);
  });

  test.each(["libredb", "keycloak"])("changes nothing when the dump of %s is cut off", (db) => {
    backUp();
    const path = join(backup, `${db}.dump`);
    // The table of contents at the front stays whole, so only reading the data shows the damage.
    truncateSync(path, statSync(path).size - 20);
    expect(run([docker, "exec", "-i", SERVER, "pg_restore", "--list"], { stdin: readFileSync(path) }).code).toBe(0);
    sql("libredb", "INSERT INTO platform.users VALUES ('after');");
    const result = restore();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("pg_restore: error: could not read from input file: end of file");
    expect(sql("libredb", "SELECT string_agg(name, ' ') FROM platform.users;")).toBe("before after");
    expect(sql("keycloak", "SELECT name FROM realm;")).toBe("libredb");
  }, 120_000);

  test("brings back the backup of a release whose successor added tables to Studio's schema, and names what it drops", () => {
    backUp();
    // What the later release did since: new tables, a rewritten value and a row the backup does not hold.
    sql(
      "libredb",
      `CREATE TABLE studio.storage_meta (key text); ALTER TABLE studio.storage_meta OWNER TO libredb_studio; INSERT INTO studio.storage_meta VALUES ('credential_envelope');
       CREATE TABLE studio.user_storage_pre_reseal_1 AS TABLE studio.user_storage;
       CREATE TABLE platform.later (name text REFERENCES platform.users);
       UPDATE studio.user_storage SET data = 'v2'; INSERT INTO platform.users VALUES ('after');
       CREATE VIEW public.site_report AS SELECT name FROM bridge.users_v1;`,
    );

    const result = restore();
    expect(result).toMatchObject({ code: 0 });
    // An object of the site's own that reads the schemas goes with them, so the restore names it; the archive holds the
    // one that existed at the backup.
    expect(result.stderr).toContain("drop cascades to view site_report");
    expect(sql("libredb", "SELECT to_regclass('public.site_report') IS NULL; SELECT count(*) FROM public.site_view;")).toBe("t\n1");

    const tables = SCHEMAS.map((schema) => `'${schema}'`).join(", ");
    expect(sql("libredb", `SELECT string_agg(schemaname || '.' || tablename, ' ' ORDER BY schemaname, tablename) FROM (SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN (${tables})) t;`)).toBe(
      "platform.users studio.user_storage",
    );
    expect(sql("libredb", "SELECT string_agg(name, ' ') FROM platform.users; SELECT data FROM studio.user_storage;")).toBe("before\nv1");
    expect(sql("libredb", "SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'studio'; SELECT has_table_privilege('libredb_platform', 'bridge.users_v1', 'SELECT');")).toBe("libredb_studio\nt");
    expect(sql("libredb", "SELECT count(*) FROM pg_db_role_setting WHERE setrole = 'libredb_studio'::regrole;")).toBe("1");
    expect(sql("keycloak", "SELECT name FROM realm;")).toBe("libredb");
  }, 120_000);
});
