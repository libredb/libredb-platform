// The check that keeps Studio 1.x and 2.x off one database. Kubernetes starts the new Studio pod before it stops the
// old one, and a Studio 1.x that reads a credential 2.x stored drops it and deletes it with its next save. So the
// chart's bootstrap hook, which runs before the release changes any Deployment, refuses an upgrade to Studio 2.x while
// an instance of 1.x still reports, and names the command that stops it. It stops nothing itself.
// It cannot see an instance that has not reported yet: a Studio whose first heartbeat fails, as a new pod's may before
// the cluster's network policies admit it, reports 30 seconds later.
// The chart's studio-instances init container reads the heartbeats of bridge.studio_instance as libredb_platform and
// writes what it found to STUDIO_INSTANCES_FILE. Docker mode needs no such check: its one Studio container has a fixed
// name, so Compose stops the old one before it starts the new one.
import { z } from "zod";
import { ExitCode } from "../cli/exit-codes";
import { compareReleaseVersions } from "../release/compat";
import { parseResult, parseResults, resultQuery } from "../sql/runner";
import { WORKLOADS } from "./names";
import { RefusedError } from "./refused";

/** Where the studio-instances init container writes its report. */
export const STUDIO_INSTANCES_FILE = "/tmp/studio-instances.out";

/** The report of a namespace whose bootstrap job never ran: there is no database login yet. */
export const NO_INSTALLATION = "no-installation";

/** The report when PostgreSQL did not answer libredb_platform. */
export const UNREACHABLE = "unreachable";

/** Studio's contract counts an instance not seen for 2 minutes, four missed beats, as down. */
const LIVE_MINUTES = 2;

/** The first release that runs Studio 2.x. */
const FIRST_STUDIO_2_RELEASE = "1.4.0";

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

export interface StudioUpgrade {
  /** The content of STUDIO_INSTANCES_FILE, or undefined when the init container wrote none. */
  report: string | undefined;
  /** The release the installation last ran, or undefined when none is recorded. */
  recordedRelease: string | undefined;
  /** The version the release's Studio build reports. */
  studioVersion: string;
  namespace: string;
  log: (line: string) => void;
}

/** Refuses a release of Studio 2.x while an instance of Studio 1.x reported within the window. */
export function checkRunningStudio({ report, recordedRelease, studioVersion, namespace, log }: StudioUpgrade): void {
  if ((majorOf(studioVersion) ?? 0) < 2) return;
  if (report === undefined) {
    throw new Error(`the chart's ${STUDIO_INSTANCES} init container wrote no ${STUDIO_INSTANCES_FILE}`);
  }
  if (report.trim() === NO_INSTALLATION) return;
  if (report.trim() === UNREACHABLE) {
    if (recordedRelease !== undefined && compareReleaseVersions(recordedRelease, FIRST_STUDIO_2_RELEASE) < 0) {
      throw new Error(
        `PostgreSQL did not answer, so this upgrade from LibreDB ${recordedRelease} cannot tell whether its Studio 1.x ` +
          "still runs; bring the database back and run this upgrade again",
      );
    }
    const why = recordedRelease === undefined ? "no release is recorded as installed" : `LibreDB ${recordedRelease} runs Studio 2.x`;
    log(`studio: PostgreSQL did not answer, so no heartbeat was read; ${why}`);
    return;
  }
  const live = parseResult(studioInstances, parseResults(report).get(STUDIO_INSTANCES), "studio instances");
  for (const { id, version } of live.filter((instance) => majorOf(instance.version) === undefined)) {
    log(`studio: instance ${id} reports the version ${version}, which is no release version, so it counts as no Studio 1.x`);
  }
  const old = live.filter((instance) => (majorOf(instance.version) ?? 2) < 2);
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
