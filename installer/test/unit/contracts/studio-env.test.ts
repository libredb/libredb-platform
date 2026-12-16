import { describe, expect, test } from "bun:test";
import { STUDIO_ENV, STUDIO_FORBIDDEN, type StudioEnvKey } from "../../../src/contracts/studio";
import { MOBILE_CLIENT_ID, STUDIO_API_AUDIENCE } from "../../../src/keycloak/desired";
import { EnvRenderError, renderEnv } from "../../../src/model/env-render";
import { renderStudioEnv, type StudioEnvInputs } from "../../../src/model/studio-env";
import { desiredFixture, POSTGRES } from "./fixture";

const inputs: StudioEnvInputs = {
  postgres: POSTGRES,
  secrets: {
    oidcClientSecret: "studio-client-secret",
    jwtSecret: "jwt-secret",
    storageEncryptionKey: "storage-key",
    databasePassword: "studio-db-password",
  },
};

// The governable engines of the pinned Studio's engine catalog, which the app's engines.test.ts holds equal to
// STUDIO_ENV.GOVERNANCE_ALLOWED_ENGINES.
const ALLOWED_ENGINES =
  "bigquery,cassandra,clickhouse,couchbase,databend,db2,druid,elasticsearch,etcd,firebird,firestore,influxdb,influxdb3,kafka,kubernetes,libsql,milvus,modbus,mongodb,mqtt,mssql,mtconnect,mysql,neo4j,netconf,opcua,opensearch,oracle,oxia,postgres,prometheus,qdrant,rabbitmq,redis,s3,snmp,snowflake,spark,sparkplug,trino,weaviate";

const GOVERNANCE_REQUIRED = new Set(["always", "oidc", "governance", "internal-ca"]);

describe("renderStudioEnv", () => {
  test("the governance Studio env sets every variable required in governance mode, GOVERNANCE_INSTANCE_ID=libredb-studio included, and none of the variables that must be unset", () => {
    const env = renderStudioEnv(desiredFixture(), inputs);
    const required = (Object.keys(STUDIO_ENV) as StudioEnvKey[]).filter((key) =>
      GOVERNANCE_REQUIRED.has(STUDIO_ENV[key].required),
    );
    expect(required.length).toBeGreaterThan(0);
    for (const key of required) expect(env[key]).toBeString();
    expect(env.GOVERNANCE_INSTANCE_ID).toBe("libredb-studio");
    for (const key of STUDIO_FORBIDDEN) expect(Object.keys(env)).not.toContain(key);
  });

  test("lists the variables Studio 2.1.0 refuses beside governance mode among those that must be unset", () => {
    expect(STUDIO_FORBIDDEN).toEqual(
      expect.arrayContaining(["OIDC_ROLE_PREFIX", "SEED_KUBERNETES_DISCOVERY_PATH", "KUBERNETES_ACCESS_REVIEW", "LIBREDB_PROVIDER_INSTALL"]),
    );
  });

  test("names the engines Studio admits, because Studio refuses to start while GOVERNANCE_ALLOWED_ENGINES is unset", () => {
    expect(renderStudioEnv(desiredFixture(), inputs).GOVERNANCE_ALLOWED_ENGINES).toBe(ALLOWED_ENGINES);
  });

  test("writes the governance values of contracts/env-inventory.yaml", () => {
    const env = renderStudioEnv(desiredFixture(), inputs);
    const url =
      "postgresql://libredb_studio:studio-db-password@postgres:5432/libredb?sslmode=verify-full&sslrootcert=/etc/libredb/ca/ca.crt";
    expect(env).toEqual({
      NEXT_PUBLIC_AUTH_PROVIDER: "oidc",
      OIDC_ISSUER: "https://auth.example.com/realms/libredb",
      OIDC_CLIENT_ID: "libredb-studio",
      OIDC_CLIENT_SECRET: "studio-client-secret",
      OIDC_ROLE_CLAIM: "libredb_roles",
      OIDC_ADMIN_ROLES: "admin",
      OIDC_USER_ROLES: "user",
      OIDC_PROMPT: "omit",
      OIDC_AUTO_REDIRECT: "true",
      AUTH_SESSION_TTL_SECONDS: "28800",
      JWT_SECRET: "jwt-secret",
      AUTH_BOOTSTRAP: "off",
      STORAGE_PROVIDER: "postgres",
      STORAGE_POSTGRES_URL: url,
      STORAGE_POSTGRES_SCHEMA: "studio",
      STORAGE_ENCRYPTION_KEY: "storage-key",
      GOVERNANCE_SOURCE: "postgres",
      GOVERNANCE_POSTGRES_URL: url,
      GOVERNANCE_POSTGRES_SCHEMA: "bridge",
      GOVERNANCE_PRIVATE_KEYS_FILE: "/etc/libredb/governance/keyring.json",
      GOVERNANCE_ALLOWED_ENGINES: ALLOWED_ENGINES,
      GOVERNANCE_INSTANCE_ID: "libredb-studio",
      NODE_EXTRA_CA_CERTS: "/etc/libredb/ca/ca.crt",
      NO_PROXY:
        "platform.example.com,studio.example.com,auth.example.com,postgres,.svc,.cluster.local,localhost,127.0.0.1",
      no_proxy:
        "platform.example.com,studio.example.com,auth.example.com,postgres,.svc,.cluster.local,localhost,127.0.0.1",
      PORT: "3000",
      NODE_OPTIONS: "--max-old-space-size=384 --max-semi-space-size=8",
    });
  });

  test("writes OIDC_LOGOUT_HINT only when the release manifest verified it", () => {
    expect(renderStudioEnv(desiredFixture(), inputs).OIDC_LOGOUT_HINT).toBeUndefined();
    expect(renderStudioEnv(desiredFixture({}, true), inputs).OIDC_LOGOUT_HINT).toBe("true");
  });

  test("turns Studio's bearer channel on for libredb-mobile only while mobile.enabled is true", () => {
    const plain = renderStudioEnv(desiredFixture(), inputs);
    expect(renderStudioEnv(desiredFixture({ mobile: { enabled: false } }), inputs)).toEqual(plain);
    expect(plain.OIDC_BEARER_AUDIENCE).toBeUndefined();
    expect(plain.OIDC_BEARER_CLIENT_IDS).toBeUndefined();
    const mobile = renderStudioEnv(desiredFixture({ mobile: { enabled: true } }), inputs);
    expect(mobile).toEqual({ ...plain, OIDC_BEARER_AUDIENCE: "libredb-studio-api", OIDC_BEARER_CLIENT_IDS: "libredb-mobile" });
    // The audience the mobile client's tokens carry and the client Keycloak issues them to, as desired.ts names them.
    expect(mobile.OIDC_BEARER_AUDIENCE).toBe(STUDIO_API_AUDIENCE);
    expect(mobile.OIDC_BEARER_CLIENT_IDS).toBe(MOBILE_CLIENT_ID);
    expect(mobile.OIDC_BEARER_AUDIENCE).not.toBe(mobile.OIDC_CLIENT_ID);
  });

  test("studio.storedCredentials writes the re-seal or the version 2 requirement, never both, and neither by default", () => {
    const plain = renderStudioEnv(desiredFixture(), inputs);
    expect(plain.STORAGE_ENCRYPTION_RESEAL).toBeUndefined();
    expect(plain.STORAGE_ENCRYPTION_REQUIRE_V2).toBeUndefined();
    const of = (storedCredentials: string) => renderStudioEnv(desiredFixture({ studio: { storedCredentials } }), inputs);
    expect(of("accept-v1")).toEqual(plain);
    expect(of("reseal")).toEqual({ ...plain, STORAGE_ENCRYPTION_RESEAL: "true" });
    expect(of("require-v2")).toEqual({ ...plain, STORAGE_ENCRYPTION_REQUIRE_V2: "true" });
  });

  test("writes HTTPS_PROXY and NODE_USE_ENV_PROXY=1 only when network.httpsProxy is set", () => {
    const plain = renderStudioEnv(desiredFixture(), inputs);
    expect(plain.HTTPS_PROXY).toBeUndefined();
    expect(plain.NODE_USE_ENV_PROXY).toBeUndefined();
    const proxied = renderStudioEnv(desiredFixture({ network: { httpsProxy: "http://proxy.corp:3128" } }), inputs);
    expect(proxied.HTTPS_PROXY).toBe("http://proxy.corp:3128");
    expect(proxied.NODE_USE_ENV_PROXY).toBe("1");
  });

  test("never writes a variable whose producer is the app default or the operator", () => {
    const env = renderStudioEnv(desiredFixture(), inputs);
    const unwritten = (Object.keys(STUDIO_ENV) as StudioEnvKey[]).filter((key) => STUDIO_ENV[key].when === null);
    expect(unwritten).toContain("OIDC_SCOPE");
    for (const key of unwritten) expect(env[key]).toBeUndefined();
  });
});

describe("renderEnv", () => {
  const descriptor = (value: string) =>
    ({ required: "always", secret: false, producer: "installer", value, when: "always" }) as const;
  const conditions = {
    always: true,
    httpsProxy: false,
    keycloakAdminUrl: false,
    logoutHintVerified: false,
    mobileClient: false,
    storedCredentialsReseal: false,
    storedCredentialsRequireV2: false,
    volumeSize: false,
    authSecretPrevious: false,
  };

  test("refuses a template that names an input the renderer does not have, naming the variable", () => {
    expect(() => renderEnv({ A: descriptor("{{missing}}") }, {}, conditions)).toThrow(
      new EnvRenderError("A: the value template names {{missing}}, which this environment has no input for"),
    );
  });

  test("refuses a value with a line break, which no env file can carry", () => {
    expect(() => renderEnv({ A: descriptor("{{name}}") }, { name: "Acme\nCorp" }, conditions)).toThrow(
      "A: the value contains a line break or a NUL character",
    );
  });
});
