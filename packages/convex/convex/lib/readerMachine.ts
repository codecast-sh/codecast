// Which machine a card's readers start on when the server starts them (cardRescue.ts). A reader on a spent or signed out
// Claude login stops before it reads a word and uses up a try, so a machine is taken for its account first.
import { isReservedMachine, limitWindows, livePercent, pathHome, pathUnderRoot } from "@codecast/shared/contracts";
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

/** Whether a machine has `p`'s folder at the same place under a home folder of its own (~/src/app). */
function sameUnderHome(p: string, root: string): boolean {
  const [at, home] = [pathHome(p), pathHome(root)];
  return !!at && !!home && root !== home && pathUnderRoot(p.slice(at.length), root.slice(home.length));
}

/** The machine for one card's readers: the asker's own, else the one with the most room that has the folder, else one
 *  that has the asker's repository at the same place under its home, where its daemon finds it by `git_remote_url`
 *  (resolveLocalProjectPath). One whose account reports no reading comes after every one known to have room. Null:
 *  none, so the card waits. */
export function pickReaderMachine(machines: readonly ReaderMachine[], asker: Pick<Doc<"conversations">, "owner_device_id" | "git_root" | "project_path" | "git_remote_url">): Doc<"devices"> | null {
  const paths = [asker.git_root, asker.project_path].filter((p): p is string => !!p);
  const home = (m: ReaderMachine) => m.device.device_id === asker.owner_device_id;
  const holds = (m: ReaderMachine, at: (p: string, root: string) => boolean) => (m.device.local_project_roots ?? []).some((r) => paths.some((p) => at(p, r)));
  const exact = (m: ReaderMachine) => home(m) || (paths.length ? holds(m, pathUnderRoot) : !m.device.is_remote);
  const fits = machines.filter((m) => exact(m) || (!!asker.git_remote_url && holds(m, sameUnderHome)));
  const rank = (m: ReaderMachine) => (m.used === null ? 1000 : m.used) - (home(m) ? 200 : 0) + (exact(m) ? 0 : 200);
  return [...fits].sort((a, b) => rank(a) - rank(b) || b.device.last_seen - a.device.last_seen)[0]?.device ?? null;
}
