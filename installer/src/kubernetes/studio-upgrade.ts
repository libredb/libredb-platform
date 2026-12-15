// The check that keeps Studio 1.x and 2.x off one database. Kubernetes starts the new Studio pod before it stops the
// old one, and a Studio 1.x that reads a credential 2.x stored drops it and deletes it with its next save. So the
// chart's bootstrap hook, which runs before the release changes any Deployment, refuses an upgrade to Studio 2.x while
// an instance of 1.x still reports, and names the command that stops it. It stops nothing itself.
// The chart's studio-instances init container reads the heartbeats of bridge.studio_instance as libredb_platform and
// writes what it found to STUDIO_INSTANCES_FILE. One read misses a Studio whose first heartbeat failed, as a new pod's
// may before the cluster's network policies admit it: it reports one interval later. So when an upgrade from a release
// of Studio 1.x sees none, the studio-wait init container waits that long (waitForHeartbeat) and
// studio-instances-again reads once more. What stays unseen is a Studio 1.x that starts after the second read, or whose
// heartbeats keep failing although it reaches its store. Docker mode needs no such check: its one Studio container has a fixed
// name, so Compose stops the old one before it starts the new one.
import { z } from "zod";
import { ExitCode } from "../cli/exit-codes";
import { compareReleaseVersions } from "../release/compat";
import { parseResult, parseResults, resultQuery } from "../sql/runner";
import { STUDIO_HEARTBEAT_INTERVAL_MS } from "../verify/studio";
import { K8S_NAMES, WORKLOADS } from "./names";
import { RefusedError } from "./refused";

/** Where the studio-instances init container writes its report. */
export const STUDIO_INSTANCES_FILE = "/tmp/studio-instances.out";

/** The file studio-wait leaves after it waited, without which studio-instances-again keeps the first report. */
export const STUDIO_WAITED_FILE = "/tmp/studio-waited";

/** The report of a namespace whose bootstrap job never ran: there is no database login yet. */
export const NO_INSTALLATION = "no-installation";

/** The report when PostgreSQL did not answer libredb_platform. */
export const UNREACHABLE = "unreachable";

/** Studio's contract counts an instance not seen for 2 minutes, four missed beats, as down. */
const LIVE_MINUTES = 2;

/** The first release that runs Studio 2.x. */
const FIRST_STUDIO_2_RELEASE = "1.4.0";

/** What the wait adds to the interval, for a beat that a loaded node or database delays: half an interval. */
const HEARTBEAT_MARGIN_MS = STUDIO_HEARTBEAT_INTERVAL_MS / 2;

/** How long studio-wait waits: whatever beat failed before the first read, the next one has arrived by then. */
export const SECOND_READ_WAIT_MS = STUDIO_HEARTBEAT_INTERVAL_MS + HEARTBEAT_MARGIN_MS;

const STUDIO_INSTANCES = "studio-instances";

/**
 * The psql script, as libredb_platform, that prints each Studio instance seen within the window with its version. A
 * database that Platform has not migrated yet holds no bridge and so no instance.
 */
export function studioInstancesScript(): string {
  const live =
    "SELECT coalesce(jsonb_agg(jsonb_build_object('id', instance_id, 'version', studio_version) ORDER BY instance_id), " +
    `'[]'::jsonb) FROM bridge.studio_instance WHERE last_seen_at > now() - interval '${LIVE_MINUTES} minutes'`;
  return [
    "SELECT to_regclass('bridge.studio_instance') IS NOT NULL AS has_bridge \\gset",
    "\\if :has_bridge",
    resultQuery(STUDIO_INSTANCES, `(${live})`),
    "\\else",
    resultQuery(STUDIO_INSTANCES, "'[]'::jsonb"),
    "\\endif",
    "",
  ].join("\n");
}

const studioInstances = z.array(z.object({ id: z.string(), version: z.string() }).strict());

/** The major version of a Studio release, a pre-release included, or undefined for a build that names none. */
function majorOf(version: string): number | undefined {
  const match = /^(\d+)\.\d+\.\d+(?:[-+].*)?$/.exec(version);
  return match === null ? undefined : Number(match[1]);
}

/** Whether the release runs Studio 2.x, whose stored credentials a Studio 1.x on the same database deletes. */
const runsStudio2 = (studioVersion: string) => (majorOf(studioVersion) ?? 0) >= 2;

const ranStudio1 = (release: string) => compareReleaseVersions(release, FIRST_STUDIO_2_RELEASE) < 0;

type StudioInstances = z.infer<typeof studioInstances>;

/** What the init container reported: why it read no heartbeat, or the live instances. */
function readReport(report: string | undefined): typeof NO_INSTALLATION | typeof UNREACHABLE | StudioInstances {
  if (report === undefined) {
    throw new Error(`the chart's ${STUDIO_INSTANCES} init container wrote no ${STUDIO_INSTANCES_FILE}`);
  }
  const text = report.trim();
  if (text === NO_INSTALLATION || text === UNREACHABLE) return text;
  return parseResult(studioInstances, parseResults(report).get(STUDIO_INSTANCES), "studio instances");
}

/**
 * The instances that may run Studio 1.x: those that report it and, when the release before ran Studio 1.x, those whose
 * version names no release, such as a site's own build.
 */
const studio1Of = (live: StudioInstances, recordedRelease: string | undefined) => {
  const unreadable = recordedRelease !== undefined && ranStudio1(recordedRelease) ? 1 : 2;
  return live.filter((instance) => (majorOf(instance.version) ?? unreadable) < 2);
};

export interface HeartbeatWait {
  /** The first report, the content of STUDIO_INSTANCES_FILE. */
  report: string | undefined;
  /** Reads the release the installation last ran, undefined when none is recorded. */
  recordedRelease: () => Promise<string | undefined>;
  studioVersion: string;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Waits until a Studio 1.x whose heartbeat failed before the first read has sent its next one, and returns whether it
 * waited. It waits only when the first read was answered without a Studio 1.x and the installation may have run one: a
 * recorded release before 1.4.0, or none, as an install that never finished leaves it. A failed read of the release
 * fails the attempt, since a guess could let the loss through.
 */
export async function waitForHeartbeat({ report, recordedRelease, studioVersion, log, sleep }: HeartbeatWait): Promise<boolean> {
  if (!runsStudio2(studioVersion)) return false;
  const live = readReport(report);
  if (typeof live === "string" || studio1Of(live, undefined).length > 0) return false;
  let release: string | undefined;
  try {
    release = await recordedRelease();
  } catch (cause) {
    throw new Error(
      `the installed release could not be read from Secret ${K8S_NAMES.state}, so it is unknown whether Studio 1.x may ` +
        "still run; nothing was changed, and the job tries again",
      { cause },
    );
  }
  if (release !== undefined && !ranStudio1(release)) return false;
  if (studio1Of(live, release).length > 0) return false;
  const why =
    release === undefined
      ? `Secret ${K8S_NAMES.state} records no installed release, so Studio 1.x may have run here`
      : `this upgrade comes from LibreDB ${release}, which runs Studio 1.x`;
  log(
    `studio: no Studio 1.x instance reported within the last ${LIVE_MINUTES} minutes, but ${why}, and an instance whose ` +
      `first heartbeat failed sends the next one ${STUDIO_HEARTBEAT_INTERVAL_MS / 1000} s later: waiting ` +
      `${SECOND_READ_WAIT_MS / 1000} s, then reading the heartbeats once more`,
  );
  await sleep(SECOND_READ_WAIT_MS);
  return true;
}

/** What the job can find out about a managed PostgreSQL server that does not answer. */
export interface ManagedPostgres {
  /** Whether the server's Service exists, as it does for as long as the Helm release is installed. */
  serviceExists: () => Promise<boolean>;
  /** The end of the server's certificate, or undefined when none is stored. */
  certificateExpiry: () => Promise<Date | undefined>;
}

export interface StudioUpgrade {
  /** The content of STUDIO_INSTANCES_FILE, or undefined when the init container wrote none. */
  report: string | undefined;
  /** The release the installation last ran, or undefined when none is recorded. */
  recordedRelease: string | undefined;
  /** The version the release's Studio build reports. */
  studioVersion: string;
  namespace: string;
  /** undefined with an external server, whose state the job cannot see. */
  managedPostgres: ManagedPostgres | undefined;
  now: Date;
  log: (line: string) => void;
}

/**
 * Decides for a server that did not answer. After `helm uninstall` the installation's Secrets stay and its server is
 * gone until the hook is done, and `helm template` and Argo CD render an upgrade as an install, so only the server's
 * Service tells an uninstalled release from one whose database is down. An expired certificate stops every client, and
 * the bootstrap job of either release renews it, so that refusal names the one that brings no Studio 2.x.
 */
async function checkWithoutDatabase({ recordedRelease, namespace, managedPostgres, now, log }: StudioUpgrade): Promise<void> {
  if (recordedRelease === undefined || !ranStudio1(recordedRelease)) {
    const why = recordedRelease === undefined ? "no release is recorded as installed" : `LibreDB ${recordedRelease} runs Studio 2.x`;
    log(`studio: PostgreSQL did not answer, so no heartbeat was read; ${why}`);
    return;
  }
  if (managedPostgres !== undefined && !(await managedPostgres.serviceExists())) {
    log(
      `studio: LibreDB ${recordedRelease} ran in this namespace and is uninstalled: the Service ${K8S_NAMES.postgres} does not ` +
        "exist, so no Studio reaches the database",
    );
    return;
  }
  const unknown = `this upgrade from LibreDB ${recordedRelease} cannot tell whether its Studio 1.x still runs`;
  const expiry = await managedPostgres?.certificateExpiry();
  if (expiry !== undefined && expiry.getTime() < now.getTime()) {
    throw new RefusedError(
      `the certificate of ${K8S_NAMES.postgres} expired on ${expiry.toISOString()}, so nothing can connect to it and ${unknown}: ` +
        `run \`helm upgrade\` with the chart and the values of LibreDB ${recordedRelease} and without --wait, which renews the ` +
        "certificate and restarts PostgreSQL, then stop Studio and run this upgrade again",
      ExitCode.PreflightFailed,
    );
  }
  throw new RefusedError(
    `PostgreSQL did not answer, so ${unknown}; \`kubectl -n ${namespace} logs job/libredb-bootstrap -c ${STUDIO_INSTANCES}\` ` +
      "has the server's answer: bring the database back and run this upgrade again",
    ExitCode.PreflightFailed,
  );
}

/** Refuses a release of Studio 2.x while an instance of Studio 1.x reported within the window. */
export async function checkRunningStudio(upgrade: StudioUpgrade): Promise<void> {
  const { report, recordedRelease, studioVersion, namespace, log } = upgrade;
  if (!runsStudio2(studioVersion)) return;
  const live = readReport(report);
  if (live === NO_INSTALLATION) return;
  if (live === UNREACHABLE) return checkWithoutDatabase(upgrade);
  const old = studio1Of(live, recordedRelease);
  for (const { id, version } of live.filter((instance) => majorOf(instance.version) === undefined && !old.includes(instance))) {
    log(`studio: instance ${id} reports the version ${version}, which is no release version, so it counts as no Studio 1.x`);
  }
  if (old.length > 0) {
    throw new RefusedError(
      `Studio instance${old.length === 1 ? "" : "s"} ${old.map(({ id, version }) => `${id} (${version})`).join(", ")} ` +
        `reported within the last ${LIVE_MINUTES} minutes, and this release runs Studio ${studioVersion}, whose stored ` +
        "credentials a Studio 1.x on the same database deletes: stop Studio with " +
        `\`kubectl -n ${namespace} scale deployment ${WORKLOADS.studio.name} --replicas=0\`, wait ${LIVE_MINUTES} minutes ` +
        "after its last pod is gone, and run this upgrade again",
      ExitCode.UnsafeChangeRefused,
    );
  }
  log(`studio: no Studio 1.x instance reported within the last ${LIVE_MINUTES} minutes`);
}
