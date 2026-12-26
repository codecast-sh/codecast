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
 *
 * A hung machine may still be working, so one with a flow running on it is
 * given BUSY_WAIT_MS to come back, counted from when AWS found it impaired.
 * It is not left for good: it cannot report that its run ended. Then the owner
 * of each run there is told (convex hostReboots.ts). Codecast does not know of
 * a program started outside a flow, so a machine kept for one must be reserved.
 */
import { randomUUID } from "node:crypto";
import * as os from "node:os";
import type { CloudHost } from "../browser/cloudHost.js";
import { deviceId } from "../remote/device.js";
import type { HostDeviceRow } from "./adopt.js";
import { commentSession } from "../sessionIdentity.js";
import type { HostProvider } from "./providers/types.js";

const AUTO_REBOOT_GAP_MS = 15 * 60_000;
/** The oldest claim that may still turn into a reboot: a write and a read at the two minutes an AWS call may take, and the wait between. An older one is dropped. */
const CLAIM_GOOD_MS = 5 * 60_000;
/** When a claim no longer holds the host. The gap runs from the reboot, which can follow the claim's time by all of CLAIM_GOOD_MS and its own two minute call. */
const CLAIM_OVER_MS = AUTO_REBOOT_GAP_MS + CLAIM_GOOD_MS + 2 * 60_000;
/** How long a machine with a flow running on it, or one codecast cannot tell that of, is impaired before it is restarted. */
const BUSY_WAIT_MS = 10 * 60_000;
/** AWS lists a new tag a moment after it takes it. */
const CLAIM_SETTLE_MS = 3_000;

export interface AutoRebootDeps {
  devices: () => Promise<HostDeviceRow[]>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  asker: () => string;
  /** How many flows run on the machine these device ids name. */
  running: (deviceIds: string[]) => Promise<number>;
  /** Tell the owners of the flows running there that it was restarted. */
  tell: (deviceIds: string[], machine: string, impairedSince: number | null) => Promise<void>;
}

const server = async () => (await import("../remote/convexClient.js")).convexClient({ timeoutMs: 10_000 });

const defaultDeps: AutoRebootDeps = {
  devices: async () => (await import("./adopt.js")).serverDevices(),
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  asker: describeAsker,
  running: async (device_ids) => {
    const { client, api, token } = await server();
    return (await client.query(api.hostReboots.runningFlows, { api_token: token, device_ids })).running;
  },
  tell: async (device_ids, machine, since) => {
    const { client, api, token } = await server();
    await client.mutation(api.hostReboots.tellRunOwners, { api_token: token, device_ids, machine, ...(since ? { impaired_since: since } : {}) });
  },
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

/** Reboot `host`, impaired since `since`, if nothing speaks against it. Returns why it was left alone, or undefined once AWS took the reboot. */
export async function autoReboot(host: CloudHost, provider: HostProvider, since: number | null, deps: AutoRebootDeps = defaultDeps): Promise<string | undefined> {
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

  const deviceIds = rows.map((d) => d.device_id);
  if (since === null || deps.now() - since < BUSY_WAIT_MS) {
    const running = await deps.running(deviceIds).catch(() => null);
    if (running !== 0) {
      const busy = running === null ? "codecast could not read whether a flow is running on it" : `${running} ${running === 1 ? "flow is" : "flows are"} running on it`;
      return since === null ? `${busy}, and AWS does not say since when it is down. A person can reboot it`
        : `${busy}, so it has until ${new Date(since + BUSY_WAIT_MS).toISOString().slice(11, 16)} UTC to come back. If it is still down then, try again; a person can reboot it now`;
    }
  }

  const mine = randomUUID();
  let wrote = false;
  try {
    const before = claims.read(host);
    const last = Object.values(before).find((record) => !isOver(record, deps.now()));
    if (last) return `an automatic reboot of it was claimed at ${last}, less than ${CLAIM_OVER_MS / 60_000} minutes ago, and may have gone ahead. If it is still down after that, try again; a person can reboot it now`;
    takeBack(claims, host, Object.keys(before));
    // Written before the reboot, so no reboot goes unrecorded.
    const at = deps.now();
    wrote = true;
    claims.write(host, mine, `${new Date(at).toISOString()} ${deps.asker()}`);
    await deps.sleep(CLAIM_SETTLE_MS);
    const after = claims.read(host);
    const other = Object.entries(after).find(([id, record]) => id !== mine && !isOver(record, deps.now()))?.[1];
    const drop = other ? `another machine asked to reboot it at the same moment (${other}), so this one gave way. If it is still down in a few minutes, try again`
      : !after[mine] ? "the record of the reboot did not hold"
        : deps.now() - at > CLAIM_GOOD_MS ? "recording the reboot took too long, so another machine may have acted since. Try again"
          : undefined;
    if (drop) {
      takeBack(claims, host, [mine]);
      return drop;
    }
  } catch (err) {
    // No reboot was sent, and a write whose answer was lost may still have landed.
    if (wrote) takeBack(claims, host, [mine]);
    return `the reboot could not be recorded (${detailOf(err)})`;
  }
  // A claim stays when this throws: AWS may have taken the reboot and its answer been lost.
  provider.reboot(host);
  // Best effort: the reboot is under way whether or not the owners hear of it.
  await deps.tell(deviceIds, rows[0]!.label ?? host.id, since).catch(() => {});
  return undefined;
}

/** Whether a claim is old enough to reboot again. One whose time cannot be read never is. */
const isOver = (record: string, now: number): boolean => now - Date.parse(record.split(" ")[0]!) >= CLAIM_OVER_MS;

/** Best effort: a claim left behind only keeps the host from an automatic reboot until it is over. */
function takeBack(claims: NonNullable<HostProvider["rebootClaims"]>, host: CloudHost, ids: string[]): void {
  if (!ids.length) return;
  try { claims.remove(host, ids); } catch { /* AWS refused */ }
}

const detailOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
