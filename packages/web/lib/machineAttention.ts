import { syncHoldOf } from "@codecast/shared/contracts";
import { ghWatchNow } from "@codecast/shared/contracts/watchedPr";
import { OVERLOADED_HOUR_MS } from "../hooks/useDaemonHealth";
import { describeDeviceFreeze } from "./daemonHealthCopy";
import type { Device } from "./deviceRow";

export type MachineAttention = { text: string; colorVar: string };

/** A checkout's folder name, which is how the page names a repo. */
export function repoBase(root: string): string {
  return root.split("/").filter(Boolean).pop() ?? root;
}

/**
 * What on a machine wants a look from its person, said on its closed row and
 * counted on its closed pool: a repo it cannot fetch, a sync that waits, a
 * daemon frozen past the hourly budget (a smaller freeze stays in the details).
 */
export function machineAttention(d: Device): MachineAttention[] {
  const blocked = (d.git_plane ?? []).filter((r) => r.needs_access).map((r) => repoBase(r.root));
  const hold = d.online ? syncHoldOf(d) : undefined;
  const freeze = (d.loop_freeze_1h_ms ?? 0) >= OVERLOADED_HOUR_MS ? describeDeviceFreeze(d) : null;
  // gh cannot read the pull requests this machine watches: the one thing on it only its person can mend (GhWatchCard).
  const gh = ghWatchNow(d.gh_watch, Date.now());
  return [
    ...(gh ? [{ text: gh.problem === "signed_out" ? "gh is signed out" : `gh has no access to ${(gh.repos ?? []).join(", ")}`, colorVar: "--sol-yellow" }] : []),
    ...(blocked.length ? [{ text: `Needs access to ${blocked.join(", ")}`, colorVar: "--sol-yellow" }] : []),
    ...(hold ? [{ text: hold, colorVar: "--sol-yellow" }] : freeze ? [freeze] : []),
  ];
}
