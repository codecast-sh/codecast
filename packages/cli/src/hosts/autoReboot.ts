/**
 * Whether codecast may restart a running host whose OS stopped answering, and
 * the record it leaves when it does (browser/cloudHost.ts ensureUp).
 *
 * Any command from any of a person's machines can find the same host hung. On
 * 2026-12-23 two Macs restarted one server three minutes apart, eight minutes
 * after a person had, while it was kept for a job. So a reserved host is left
 * to a person, and the last automatic reboot is written on the instance itself
 * as an AWS tag, the one place every machine that can reboot it also reads.
 * Each write is a CreateTags event in CloudTrail, which keeps the older ones.
 */
import * as os from "node:os";
import type { CloudHost } from "../browser/cloudHost.js";
import { deviceId } from "../remote/device.js";
import type { HostDeviceRow } from "./adopt.js";
import type { HostProvider } from "./providers/types.js";

export const AUTO_REBOOT_GAP_MS = 15 * 60_000;
/** AWS lists a new tag a moment after it takes it; a second machine's claim shows by then. */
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
  const session = env.CODECAST_CONVERSATION_ID || env.CODECAST_SESSION_ID || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || "none";
  const end = argv.findIndex((a) => !/^_?[a-z][a-z-]{0,19}$/.test(a));
  const command = argv.slice(0, Math.min(2, end < 0 ? argv.length : end)).join(" ") || "unknown";
  return `machine ${machine} / session ${session} / command cast ${command}`.replace(/[^\w +\-=.:/@]/g, "_").slice(0, 220);
}

/** Reboot `host` if nothing speaks against it. Returns why it was left alone, or undefined once AWS took the reboot. */
export async function autoReboot(host: CloudHost, provider: HostProvider, deps: AutoRebootDeps = defaultDeps): Promise<string | undefined> {
  if (!provider.reboot || !provider.rebootRecord) return "its provider keeps no record of reboots";
  let row: HostDeviceRow | undefined;
  try {
    row = (await deps.devices()).find((d) => d.cloud_host?.instance_id === host.id || (!!host.deviceId && d.device_id === host.deviceId));
  } catch (err) {
    return `codecast could not read whether it is reserved (${detailOf(err)}). A person can reboot it`;
  }
  if (!row) return "codecast lists no device for it, so whether it is reserved is unknown. A person can reboot it";
  const reserved = row.reserved_for?.trim();
  if (reserved) return `it is reserved for "${reserved}". A person or the job's owner must reboot it`;

  try {
    const last = provider.rebootRecord.read(host);
    if (last) {
      const at = Date.parse(last.split(" ")[0]!);
      if (Number.isNaN(at)) return `the record of its last automatic reboot is unreadable (${last})`;
      if (deps.now() - at < AUTO_REBOOT_GAP_MS) return `codecast already rebooted it at ${last}, less than ${AUTO_REBOOT_GAP_MS / 60_000} minutes ago`;
    }
    // Written before the reboot, so no reboot goes unrecorded, and read back,
    // so of two machines that got here together only the later writer goes on.
    const record = `${new Date(deps.now()).toISOString()} ${deps.asker()}`;
    provider.rebootRecord.write(host, record);
    await deps.sleep(CLAIM_SETTLE_MS);
    const kept = provider.rebootRecord.read(host);
    if (kept !== record) return `another machine is rebooting it (${kept ?? "its record did not hold"})`;
  } catch (err) {
    return `the reboot could not be recorded (${detailOf(err)})`;
  }
  provider.reboot(host);
  return undefined;
}

const detailOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
