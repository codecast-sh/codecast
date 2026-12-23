/**
 * Whether codecast may restart a running host whose OS stopped answering, and
 * the record it leaves when it does (browser/cloudHost.ts ensureUp).
 *
 * Any command from any of a person's machines can find the same host hung. On
 * 2026-12-23 two Macs restarted one server three minutes apart, eight minutes
 * after a person had, while it was kept for a job. So a reserved host is left
 * to a person, and every automatic reboot is written on the instance itself as
 * an AWS tag, the one place every machine that can reboot it also reads.
 * Each write is a CreateTags event in CloudTrail, which keeps the older ones.
 *
 * Every asker writes a tag of its own, then reads them all and gives way to any
 * other. No write can hide another's, so of two askers the one whose write
 * lands last always sees both, however slow either call was (one AWS call has
 * taken 70 seconds). When both see both, neither reboots, and since each takes
 * its tag back the next try can.
 */
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import type { CloudHost } from "../browser/cloudHost.js";
import { deviceId } from "../remote/device.js";
import type { HostDeviceRow } from "./adopt.js";
import { commentSession } from "../sessionIdentity.js";
import type { HostProvider } from "./providers/types.js";

export const AUTO_REBOOT_GAP_MS = 15 * 60_000;
/** AWS lists a new tag a moment after it takes it. */
const CLAIM_SETTLE_MS = 3_000;

export interface AutoRebootDeps {
  devices: () => Promise<HostDeviceRow[]>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  asker: () => string;
}

const defaultDeps: AutoRebootDeps = {
  devices: async () => (await import("./adopt.js")).serverDevices(),
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  asker: describeAsker,
};

/**
 * Which machine, session and command this process is. The command is its verbs
 * alone: what follows them can be a person's prompt. Kept to the characters an
 * AWS tag value takes.
 */
export function describeAsker(env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2), machine = `${os.hostname()} ${deviceId().slice(0, 8)}`): string {
  const session = env.CODECAST_CONVERSATION_ID || commentSession(null, env) || "none";
  const end = argv.findIndex((a) => !/^_?[a-z][a-z-]{0,19}$/.test(a));
  const command = argv.slice(0, Math.min(2, end < 0 ? argv.length : end)).join(" ") || "unknown";
  return `machine ${machine} / session ${session} / command cast ${command}`.replace(/[^\w +\-=.:/@]/g, "_").slice(0, 220);
}

/** Reboot `host` if nothing speaks against it. Returns why it was left alone, or undefined once AWS took the reboot. */
export async function autoReboot(host: CloudHost, provider: HostProvider, deps: AutoRebootDeps = defaultDeps): Promise<string | undefined> {
  const claims = provider.rebootClaims;
  if (!provider.reboot || !claims) return "its provider keeps no record of reboots";
  let rows: HostDeviceRow[];
  try {
    rows = (await deps.devices()).filter((d) => d.cloud_host?.instance_id === host.id || (!!host.deviceId && d.device_id === host.deviceId));
  } catch (err) {
    return `codecast could not read whether it is reserved (${detailOf(err)}). A person can reboot it`;
  }
  if (!rows.length) return "codecast lists no device for it, so whether it is reserved is unknown. A person can reboot it";
  // A host set up twice has two rows, and a reservation on either holds it.
  const reserved = rows.map((d) => d.reserved_for?.trim()).find(Boolean);
  if (reserved) return `it is reserved for "${reserved}". A person or the job's owner must reboot it`;

  const mine = randomUUID();
  try {
    const before = claims.read(host);
    const last = Object.values(before).find((record) => !isOver(record, deps.now()));
    if (last) return `codecast already asked to reboot it at ${last}, less than ${AUTO_REBOOT_GAP_MS / 60_000} minutes ago`;
    // Written before the reboot, so no reboot goes unrecorded.
    claims.write(host, mine, `${new Date(deps.now()).toISOString()} ${deps.asker()}`);
    await deps.sleep(CLAIM_SETTLE_MS);
    const after = claims.read(host);
    const other = Object.entries(after).find(([id, record]) => id !== mine && !isOver(record, deps.now()))?.[1];
    if (other || !after[mine]) {
      takeBack(claims, host, [mine]);
      return other ? `another machine is rebooting it (${other})` : "the record of the reboot did not hold";
    }
    takeBack(claims, host, Object.keys(before));
  } catch (err) {
    return `the reboot could not be recorded (${detailOf(err)})`;
  }
  // A claim stays when this throws: AWS may have taken the reboot and its answer been lost.
  provider.reboot(host);
  return undefined;
}

/** Whether a claim is old enough to reboot again. One whose time cannot be read never is. */
const isOver = (record: string, now: number): boolean => now - Date.parse(record.split(" ")[0]!) >= AUTO_REBOOT_GAP_MS;

/** Best effort: a claim left behind only keeps the host from an automatic reboot until it is over. */
function takeBack(claims: NonNullable<HostProvider["rebootClaims"]>, host: CloudHost, ids: string[]): void {
  if (!ids.length) return;
  try { claims.remove(host, ids); } catch { /* AWS refused */ }
}

const detailOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
