import { describe, expect, test } from "bun:test";
import { RELEASE_KEY, runBootstrap, runStudioWait, STATE_KEY } from "../../../src/kubernetes/bootstrap";
import { K8S_NAMES } from "../../../src/kubernetes/names";
import { RefusedError } from "../../../src/kubernetes/refused";
import {
  checkRunningStudio,
  NO_INSTALLATION,
  SECOND_READ_WAIT_MS,
  STUDIO_INSTANCES_FILE,
  studioInstancesScript,
  UNREACHABLE,
} from "../../../src/kubernetes/studio-upgrade";
import { RESULT_PREFIX } from "../../../src/sql/runner";
import { emptyState } from "../../../src/state/store";
import { STUDIO_HEARTBEAT_INTERVAL_MS } from "../../../src/verify/studio";
import { manifestFixture } from "../release/fixture";
import { EXTERNAL_POSTGRES, files, installation, io, MemoryObjects } from "./fixture";

const report = (...instances: [string, string][]) =>
  `${RESULT_PREFIX} studio-instances ${JSON.stringify(instances.map(([id, version]) => ({ id, version })))}\n`;

async function check(text: string | undefined, overrides: Partial<Parameters<typeof checkRunningStudio>[0]> = {}) {
  const lines: string[] = [];
  await checkRunningStudio({
    report: text,
    recordedRelease: "1.3.1",
    studioVersion: "2.2.0",
    namespace: "acme",
    managedPostgres: undefined,
    now: new Date("2026-12-16T00:00:00Z"),
    log: (line) => lines.push(line),
    ...overrides,
  });
  return lines;
}

async function refusal(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("nothing was refused");
}

/** The managed server of an installed release, whose certificate is valid until `expiry`. */
const managed = (expiry: string | undefined, installed = true) => ({
  serviceExists: async () => installed,
  certificateExpiry: async () => (expiry === undefined ? undefined : new Date(expiry)),
});

describe("an upgrade to Studio 2.x while a Studio 1.x instance runs", () => {
  test("is refused in one sentence that names the instance, its version, the command that stops Studio and the wait", async () => {
    const error = (await refusal(() => check(report(["libredb-studio", "1.1.0"])))) as RefusedError;
    expect(error).toBeInstanceOf(RefusedError);
    // Exit 6 fails the Job at once instead of retrying.
    expect(error.exitCode).toBe(6);
    expect(error.message).toBe(
      "Studio instance libredb-studio (1.1.0) reported within the last 2 minutes, and this release runs Studio 2.2.0, " +
        "whose stored credentials a Studio 1.x on the same database deletes: stop Studio with " +
        "`kubectl -n acme scale deployment libredb-studio --replicas=0`, wait 2 minutes after its last pod is gone, " +
        "and run this upgrade again",
    );
  });

  test("names every old instance, and no instance of Studio 2.x", async () => {
    const { message } = await refusal(() => check(report(["studio-a", "1.1.0"], ["studio-b", "2.2.0"], ["studio-c", "0.18.3"])));
    expect(message).toStartWith("Studio instances studio-a (1.1.0), studio-c (0.18.3) reported");
    expect(message).not.toContain("studio-b");
  });

  test("goes on once no old instance reported within the window", async () => {
    expect(await check(report())).toEqual(["studio: no Studio 1.x instance reported within the last 2 minutes"]);
  });

  test("is never refused for Studio 2.x and later, whatever release ran before", async () => {
    for (const version of ["2.0.0", "2.2.0", "2.3.0-rc.1", "10.0.0"]) {
      for (const recordedRelease of ["1.3.1", "1.4.0", "2.0.0", undefined]) {
        await check(report(["libredb-studio", version]), { recordedRelease });
      }
    }
  });

  test("does not matter to a release that pins Studio 1.x", async () => {
    expect(await check(report(["libredb-studio", "1.1.0"]), { studioVersion: "1.1.0" })).toEqual([]);
  });

  test("is refused for an instance whose version names no release, when the release before ran Studio 1.x", async () => {
    const error = (await refusal(() => check(report(["libredb-studio", "nightly"])))) as RefusedError;
    expect(error.exitCode).toBe(6);
    expect(error.message).toStartWith("Studio instance libredb-studio (nightly) reported within the last 2 minutes");
  });

  test("says when an instance reports such a version and no release before 1.4.0 is recorded", async () => {
    for (const recordedRelease of ["1.4.0", undefined]) {
      expect(await check(report(["libredb-studio", "nightly"]), { recordedRelease })).toEqual([
        "studio: instance libredb-studio reports the version nightly, which is no release version, so it counts as no Studio 1.x",
        "studio: no Studio 1.x instance reported within the last 2 minutes",
      ]);
    }
  });
});

describe("what the init container could not read", () => {
  test("a namespace without an installation has no Studio to stop", async () => {
    expect(await check(`${NO_INSTALLATION}\n`, { recordedRelease: undefined })).toEqual([]);
  });

  test("an unreachable database stops an upgrade from a release before 1.4.0, at once and without a retry", async () => {
    for (const managedPostgres of [undefined, managed("2028-01-01T00:00:00Z"), managed(undefined)]) {
      const error = (await refusal(() => check(`${UNREACHABLE}\n`, { managedPostgres }))) as RefusedError;
      expect(error).toBeInstanceOf(RefusedError);
      expect(error.exitCode).toBe(3);
      expect(error.message).toBe(
        "PostgreSQL did not answer, so this upgrade from LibreDB 1.3.1 cannot tell whether its Studio 1.x still runs; " +
          "`kubectl -n acme logs job/libredb-bootstrap -c studio-instances` has the server's answer: bring the database back " +
          "and run this upgrade again",
      );
    }
  });

  test("an installation whose Helm release was uninstalled has no Studio to stop, and the job says so", async () => {
    expect(await check(`${UNREACHABLE}\n`, { managedPostgres: managed(undefined, false) })).toEqual([
      "studio: LibreDB 1.3.1 ran in this namespace and is uninstalled: the Service libredb-postgres does not exist, so no Studio reaches the database",
    ]);
  });

  test("an expired certificate, which only a bootstrap job renews, names the upgrade that renews it", async () => {
    const error = (await refusal(() => check(`${UNREACHABLE}\n`, { managedPostgres: managed("2026-12-15T00:00:00Z") }))) as RefusedError;
    expect(error.exitCode).toBe(3);
    expect(error.message).toBe(
      "the certificate of libredb-postgres expired on 2026-12-15T00:00:00.000Z, so nothing can connect to it and this upgrade from " +
        "LibreDB 1.3.1 cannot tell whether its Studio 1.x still runs: run `helm upgrade` with the chart and the values of " +
        "LibreDB 1.3.1 and without --wait, which renews the certificate and restarts PostgreSQL, then stop Studio and run this upgrade again",
    );
  });

  test("an unreachable database never stops an upgrade from 1.4.0 on, nor an install that never finished", async () => {
    for (const recordedRelease of ["1.4.0", "1.5.0", "2.0.0", undefined]) {
      expect(await check(`${UNREACHABLE}\n`, { recordedRelease })).toEqual([
        "studio: PostgreSQL did not answer, so no heartbeat was read; " +
          (recordedRelease === undefined ? "no release is recorded as installed" : `LibreDB ${recordedRelease} runs Studio 2.x`),
      ]);
    }
  });

  test("a missing or empty report is an error of the chart, never a pass", async () => {
    expect((await refusal(() => check(undefined))).message).toContain(STUDIO_INSTANCES_FILE);
    expect((await refusal(() => check(""))).message).toContain("studio instances");
  });
});

describe("the wait before the second read", () => {
  /** Runs the wait with a clock that only records, in a namespace whose state Secret holds `release`. */
  async function wait(text: string | undefined, release: string | undefined, studioVersion = "2.2.0") {
    const objects = new MemoryObjects();
    if (release !== undefined) objects.secrets.set(K8S_NAMES.state, { data: { [RELEASE_KEY]: release }, type: "Opaque" });
    const lines: string[] = [];
    const slept: number[] = [];
    const waited = await runStudioWait(studioVersion, {
      objects,
      readFile: files(text === undefined ? {} : { [STUDIO_INSTANCES_FILE]: text }),
      log: (line) => lines.push(line),
      sleep: async (ms) => void slept.push(ms),
    });
    return { waited, slept, lines };
  }

  test("is one heartbeat interval and a margin, for an upgrade from before 1.4.0 that saw no Studio 1.x, and says why", async () => {
    expect(SECOND_READ_WAIT_MS).toBeGreaterThan(STUDIO_HEARTBEAT_INTERVAL_MS);
    expect(SECOND_READ_WAIT_MS).toBeLessThan(2 * STUDIO_HEARTBEAT_INTERVAL_MS);
    for (const release of ["1.0.0", "1.3.1"]) {
      expect(await wait(report(), release)).toEqual({
        waited: true,
        slept: [SECOND_READ_WAIT_MS],
        lines: [
          `studio: no Studio 1.x instance reported within the last 2 minutes, but this upgrade comes from LibreDB ${release}, ` +
            "which runs Studio 1.x, and an instance whose first heartbeat failed sends the next one 30 s later: waiting 45 s, " +
            "then reading the heartbeats once more",
        ],
      });
    }
  });

  test("also runs when the database answers and no release is recorded, because nothing then rules Studio 1.x out", async () => {
    const { waited, slept, lines } = await wait(report(), undefined);
    expect(waited).toBe(true);
    expect(slept).toEqual([SECOND_READ_WAIT_MS]);
    expect(lines[0]).toContain("but Secret libredb-installer-state records no installed release, so Studio 1.x may have run here");
  });

  test("does not run from 1.4.0 on, for a first install, after a 1.x was seen, without an answer, or for a Studio 1.x release", async () => {
    const none = { waited: false, slept: [], lines: [] };
    for (const release of ["1.4.0", "1.4.1", "2.0.0"]) expect(await wait(report(), release)).toEqual(none);
    expect(await wait(undefined, undefined)).toEqual(none);
    expect(await wait(report(["libredb-studio", "1.1.0"]), "1.3.1")).toEqual(none);
    expect(await wait(report(["libredb-studio", "nightly"]), "1.3.1")).toEqual(none);
    expect(await wait(`${UNREACHABLE}\n`, "1.3.1")).toEqual(none);
    expect(await wait(report(), "1.3.1", "1.1.0")).toEqual(none);
  });

  test("fails the attempt when the recorded release cannot be read, with the cause, and never guesses one", async () => {
    const objects = new MemoryObjects();
    const cause = new Error("the API server answered 403");
    objects.getSecret = () => Promise.reject(cause);
    const slept: number[] = [];
    const failure = await runStudioWait("2.2.0", {
      objects,
      readFile: files({ [STUDIO_INSTANCES_FILE]: report() }),
      log: () => undefined,
      sleep: async (ms) => void slept.push(ms),
    }).catch((error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "the installed release could not be read from Secret libredb-installer-state, so it is unknown whether Studio 1.x " +
        "may still run; nothing was changed, and the job tries again",
    );
    expect((failure as Error).cause).toBe(cause);
    expect(slept).toEqual([]);
  });
});

describe("the query", () => {
  test("reads the live heartbeats by the database's clock, and passes a database without the bridge", () => {
    const script = studioInstancesScript();
    expect(script).toContain("to_regclass('bridge.studio_instance') IS NOT NULL");
    expect(script).toContain("last_seen_at > now() - interval '2 minutes'");
  });
});

describe("the bootstrap job", () => {
  test("refuses before it writes any object", async () => {
    const objects = new MemoryObjects();
    objects.secrets.set(K8S_NAMES.state, { data: { [STATE_KEY]: JSON.stringify(emptyState()), [RELEASE_KEY]: "1.3.1" }, type: "Opaque" });
    const manifest = { ...manifestFixture(), version: "1.4.0", studio: { logoutHintVerified: true, reportedVersion: "2.2.0" } };
    const run = (text: string) =>
      runBootstrap(
        { config: installation(), manifest, studioSecretName: "libredb-studio-env" },
        io(objects, files({ [STUDIO_INSTANCES_FILE]: text })).io,
      );
    expect(run(report(["libredb-studio", "1.1.0"]))).rejects.toThrow("kubectl -n libredb scale deployment libredb-studio --replicas=0");
    expect(objects.writes).toEqual([]);
    await run(report());
    expect(objects.writes.length).toBeGreaterThan(0);
  });

  test("installs again after an uninstall, and refuses an upgrade, when PostgreSQL does not answer", async () => {
    const objects = new MemoryObjects();
    const manifest = { ...manifestFixture(), version: "1.4.0", studio: { logoutHintVerified: true, reportedVersion: "2.2.0" } };
    const run = (text: string, now?: Date) =>
      runBootstrap({ config: installation(), manifest, studioSecretName: "libredb-studio-env" }, io(objects, files({ [STUDIO_INSTANCES_FILE]: text }), now).io);
    await run(`${NO_INSTALLATION}\n`);
    const state = objects.secret(K8S_NAMES.state);
    objects.secrets.set(K8S_NAMES.state, { data: { ...state, [RELEASE_KEY]: "1.3.1" }, type: "Opaque" });

    // Helm, `helm template` and Argo CD render the same job, so only the Service tells an uninstalled release apart.
    objects.services.add(K8S_NAMES.postgres);
    objects.writes.length = 0;
    expect((await refusal(() => run(`${UNREACHABLE}\n`))).message).toStartWith("PostgreSQL did not answer");
    expect((await refusal(() => run(`${UNREACHABLE}\n`, new Date("2036-01-01T00:00:00Z")))).message).toStartWith("the certificate of libredb-postgres expired on");
    expect(objects.writes).toEqual([]);

    objects.services.delete(K8S_NAMES.postgres);
    await run(`${UNREACHABLE}\n`);
    expect(objects.writes.length).toBeGreaterThan(0);
  });

  test("never takes an external server that does not answer for an uninstalled one", async () => {
    const objects = new MemoryObjects();
    objects.secrets.set(K8S_NAMES.state, { data: { [STATE_KEY]: JSON.stringify(emptyState()), [RELEASE_KEY]: "1.3.1" }, type: "Opaque" });
    const manifest = { ...manifestFixture(), version: "1.4.0", studio: { logoutHintVerified: true, reportedVersion: "2.2.0" } };
    const run = () =>
      runBootstrap(
        { config: installation(EXTERNAL_POSTGRES), manifest, studioSecretName: "libredb-studio-env" },
        io(objects, files({ [STUDIO_INSTANCES_FILE]: `${UNREACHABLE}\n` })).io,
      );
    expect((await refusal(run)).message).toStartWith("PostgreSQL did not answer");
  });
});
