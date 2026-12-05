import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Database } from "bun:sqlite";
import { runAppleScript, AppleScriptError } from "../messages/applescript";
import { messagesDir } from "../messages/archive";

// The two grants the Messages archive lives on, read from the OS itself and
// never guessed. Four words, so a product can show every grant in one list:
//   granted  the user allowed it
//   ask      undecided; one gesture (`request`) raises the OS prompt
//   off      denied, or never given; only System Settings can flip it
//   unknown  could not tell; never nag on unknown
//
// Full Disk Access has no prompt: macOS never asks, the person toggles the
// app on in System Settings. Automation is prompted the first time the app
// sends an Apple event to the target, provided the app's Info.plist carries
// NSAppleEventsUsageDescription; without that key the OS refuses silently.

export type Readiness = "granted" | "ask" | "off" | "unknown";

export const MESSAGES_APP = "com.apple.MobileSMS";

/** A directory only Full Disk Access may list. Messages is the one this package needs. */
const PROBE_DIR = messagesDir;

export function fullDiskAccess(): Readiness {
  if (process.platform !== "darwin") return "unknown";
  try {
    fs.readdirSync(PROBE_DIR());
    return "granted";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") return "off";
    return "unknown";
  }
}

const TCC_DB = () => process.env.IMSG_TCC_DB || path.join(os.homedir(), "Library", "Application Support", "com.apple.TCC", "TCC.db");

export interface TccRow {
  client: string;
  indirect_object_identifier: string | null;
  auth_value: number;
}

/** auth_value: 0 denied, 1 unknown, 2 allowed, 3 limited. No row means never asked. */
export function readinessFromTccRows(rows: TccRow[], client: string, target: string): Readiness {
  const row = rows.find((r) => r.client === client && r.indirect_object_identifier === target);
  if (!row) return "ask";
  if (row.auth_value === 2 || row.auth_value === 3) return "granted";
  if (row.auth_value === 0) return "off";
  return "unknown";
}

/**
 * Whether `client` (a bundle id, or a binary's path for a bare executable)
 * may drive `target`. Read from the user's TCC database, which needs Full
 * Disk Access itself, so before that grant the answer is unknown.
 */
export function automation(client: string, target = MESSAGES_APP): Readiness {
  if (process.platform !== "darwin") return "unknown";
  let db: Database;
  try {
    db = new Database(`file:${TCC_DB()}?immutable=1`, { readonly: true });
  } catch {
    return "unknown";
  }
  try {
    const rows = db
      .query<TccRow, [string]>("select client, indirect_object_identifier, auth_value from access where service = 'kTCCServiceAppleEvents' and indirect_object_identifier = ?")
      .all(target);
    return readinessFromTccRows(rows, client, target);
  } catch {
    return "unknown";
  } finally {
    db.close();
  }
}

/**
 * Send one harmless Apple event to the target so the OS raises its prompt.
 * Resolves to what the OS decided. Only the responsible app's own gesture
 * should call this: a prompt nobody asked for is how people learn to deny.
 */
export async function requestAutomation(target = MESSAGES_APP): Promise<Readiness> {
  try {
    await runAppleScript(`tell application id "${target}" to count of windows`, [], 60_000);
    return "granted";
  } catch (error) {
    if (error instanceof AppleScriptError && error.isPermission) return "off";
    return "unknown";
  }
}

export type PermissionKind = "fullDiskAccess" | "automation";

/** The System Settings pane for a grant, in the form every macOS since Ventura opens. */
export function settingsUrl(kind: PermissionKind): string {
  return kind === "fullDiskAccess"
    ? "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"
    : "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";
}

export function openSettings(kind: PermissionKind): void {
  Bun.spawn(["open", settingsUrl(kind)]);
}

export interface PermissionReport {
  fullDiskAccess: Readiness;
  automation: Readiness;
  /** The path or bundle id TCC knows this process by. */
  client: string;
}

/** Both grants at once, for a status line or a setup screen. */
export function permissions(client: string, target = MESSAGES_APP): PermissionReport {
  return { fullDiskAccess: fullDiskAccess(), automation: automation(client, target), client };
}
