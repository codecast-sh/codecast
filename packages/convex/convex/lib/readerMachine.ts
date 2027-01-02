// Which machine a card's readers start on when the server starts them (cardRescue.ts). A reader on a spent or signed out
// Claude login stops before it reads a word and uses up a try, so a machine is taken for its account first.
import { isHomeDirectoryPath, isReservedMachine, limitWindows, livePercent, pathHome, pathUnderRoot } from "@codecast/shared/contracts";
import type { Doc } from "../_generated/dataModel";
import { PoolReads, poolUsageOverlay } from "../accountPool";
import { claudeSignedOut, isFleetProfile, profileCanRun } from "../ccAccountsShared";
import { isNearUsageLimit } from "../ccSwitchAhead";
import { DEVICE_ONLINE_MS } from "../deviceRouting";
import { spendCapsOf } from "./spendCaps";

/** An online machine that takes work, and how much of its Claude account's fullest limit is used. `used` is null when the
 *  machine reports no reading. */
export type ReaderMachine = { device: Doc<"devices">; used: number | null };

/** The person's machines a reader can start on now, leaving out every one whose Claude login is out, refused or close to
 *  a limit. */
export async function readerMachines(ctx: { db: any }, userId: Doc<"users">["_id"], now: number): Promise<ReaderMachine[]> {
  const devices: Doc<"devices">[] = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", userId)).collect();
  // Read once for all of them.
  const [caps, reads] = [await spendCapsOf(ctx, userId, now), new PoolReads(ctx as any)];
  const out: ReaderMachine[] = [];
  for (const device of devices) {
    if (now - device.last_seen >= DEVICE_ONLINE_MS || isReservedMachine(device, devices)) continue;
    const accounts = device.cc_accounts;
    if (claudeSignedOut(accounts, now)) continue;
    const runsOn = accounts?.profiles.find((p) => isFleetProfile(p, accounts, now));
    // A pooled login's meter and standing are its holder's; one no longer shared comes back as nothing.
    const [profile] = runsOn ? await poolUsageOverlay(ctx as any, userId, [runsOn], caps, reads) : [];
    if (runsOn && (!profile || !profileCanRun(profile, now) || isNearUsageLimit(profile.usage, now))) continue;
    out.push({ device, used: profile?.usage ? Math.max(0, ...limitWindows(profile.usage).map((w) => livePercent(w, now))) : null });
  }
  return out;
}

type Asker = Pick<Doc<"conversations">, "owner_device_id" | "git_root" | "project_path" | "git_remote_url">;

/** Where a card's readers start: the machine, and the asker's folder as it is there. */
export type ReaderPlace = { device: Doc<"devices">; projectPath?: string; gitRoot?: string };

/** `p` on a machine that has its folder at the same place under a home folder of its own (~/src/app), or null. */
function underOwnHome(p: string | undefined, device: Pick<Doc<"devices">, "local_project_roots">): string | null {
  const at = p && pathHome(p);
  if (!at) return null;
  const rest = p.slice(at.length);
  for (const root of device.local_project_roots ?? []) {
    const home = pathHome(root);
    if (home && root !== home && pathUnderRoot(rest, root.slice(home.length))) return home + rest;
  }
  return null;
}

/** Whether this machine has the folder a session runs in: the same path, or the same place under its own home. A session
 *  with no folder, or in a home folder itself, runs on any machine. */
export function hasSessionFolder(device: Pick<Doc<"devices">, "local_project_roots">, conv: Pick<Doc<"conversations">, "git_root" | "project_path">): boolean {
  const paths = [conv.git_root, conv.project_path].filter((p): p is string => !!p && !isHomeDirectoryPath(p));
  return !paths.length || (device.local_project_roots ?? []).some((r) => paths.some((p) => pathUnderRoot(p, r))) || paths.some((p) => !!underOwnHome(p, device));
}

/** Where one card's readers start: the asker's own machine, else the one with the most room that has the folder, else one
 *  that has the asker's repository at the same place under its own home. That one is given the path it has there: a
 *  laptop's path aimed at a cloud host parks the reader until a laptop prepares the host (cloudPlacementFor), and a
 *  worktree it lacks is found by `git_remote_url` (the daemon's resolveLocalProjectPath). Any machine known to have room
 *  comes before every one whose account reports no reading. Null: none, so the card waits. */
export function pickReaderMachine(machines: readonly ReaderMachine[], asker: Asker): ReaderPlace | null {
  const paths = [asker.git_root, asker.project_path].filter((p): p is string => !!p);
  const places = machines.flatMap(({ device, used }) => {
    const home = device.device_id === asker.owner_device_id;
    const room = used === null ? 1000 : used;
    const exact = home || (paths.length ? (device.local_project_roots ?? []).some((r) => paths.some((p) => pathUnderRoot(p, r))) : !device.is_remote);
    if (exact) return [{ rank: room - (home ? 200 : 0), place: { device, projectPath: asker.project_path, gitRoot: asker.git_root } }];
    const [projectPath, gitRoot] = asker.git_remote_url ? [underOwnHome(asker.project_path, device), underOwnHome(asker.git_root, device)] : [null, null];
    return projectPath || gitRoot ? [{ rank: room + 200, place: { device, projectPath: projectPath ?? undefined, gitRoot: gitRoot ?? undefined } }] : [];
  });
  return places.sort((a, b) => a.rank - b.rank || b.place.device.last_seen - a.place.device.last_seen)[0]?.place ?? null;
}
