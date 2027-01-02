// What a publish of deploy targets may say for itself (deployTargets.publish). The rows it writes decide which machine
// runs a send, which workflow codecast's GitHub app dispatches and which CI's word sends a commit, so the server checks
// what it can and leaves the rest to an admin:
//
//  - The machine is the publisher's own.
//  - Its commit is no newer than the server knows it to be, so no publish can stand over every later one. A member's
//    dates the targets only once codecast has read it on main.
//  - What the targets declare (command, workflow, CI, policy, paths, which machine they are pinned to) changes only by an
//    admin of the team. A member's checkout still publishes what already stands, which places unpinned targets on their
//    machine, and declares the first targets of a repository that has none, when they name no GitHub workflow.
import type { Doc, Id } from "../_generated/dataModel";
import { ownDevice } from "./ownDevice";

/** The keys of a target its file declares; its machine and standby list are compared apart (pinsMoved). */
const DECLARED = ["command", "runs", "live", "rollback", "policy", "paths", "unless", "ship_stage", "workflow", "rollback_inputs", "ci_workflow", "deadline", "start"] as const;

type Declared = Partial<Record<(typeof DECLARED)[number] | "fallback_workflow", unknown>> & { name: string; machine?: string; standby?: string[] };

/** One value whatever order its keys were written in, and an absent one as null. */
const canonical = (value: unknown): string => JSON.stringify(value ?? null, (_k, val) =>
  (val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).sort(([a], [b]) => (a < b ? -1 : 1))) : val));

/** What a declared target would change of the row that stands, as its first differing key, or null. */
export function changedKey(t: Declared, row: Doc<"deploy_targets">): string | null {
  for (const k of DECLARED) if (canonical(t[k]) !== canonical(row[k])) return k;
  // An older cast leaves these three out, which keeps the row's.
  if (t.fallback_workflow !== undefined && (t.fallback_workflow || undefined) !== row.fallback_workflow) return "fallback_workflow";
  if (t.machine !== undefined && t.machine !== row.machine) return "machine";
  // The target's own machine is left out of the row's list (placeStandby).
  const standby = (list: string[]) => canonical(list.filter((m) => !row.device_id?.startsWith(m)));
  if (t.standby !== undefined && standby(t.standby) !== standby((row.standby ?? []).map((s) => s.machine))) return "standby";
  return null;
}

/** Why this member's publish does not stand, or null when it does. Admins' always do. */
export function publishRefusal(isAdmin: boolean, targets: Declared[], standing: Doc<"deploy_targets">[]): string | null {
  if (isAdmin) return null;
  const admin = "an admin of the team publishes that";
  if (!standing.length) {
    const t = targets.find((x) => x.workflow || x.fallback_workflow);
    return t ? `${t.name} is sent through a GitHub workflow, and ${admin}` : null;
  }
  const names = new Set(targets.map((t) => t.name.trim().toLowerCase()));
  const gone = standing.find((r) => !names.has(r.name));
  if (gone) return `it leaves out ${gone.name}, and ${admin}`;
  for (const t of targets) {
    const row = standing.find((r) => r.name === t.name.trim().toLowerCase());
    if (!row) return `it adds ${t.name}, and ${admin}`;
    const key = changedKey(t, row);
    if (key) return `it changes ${row.name}'s ${key}, and ${admin}`;
  }
  return null;
}

/** The publisher's machine: one of their own, as it reports itself to codecast. */
export async function requirePublishingDevice(ctx: any, userId: Id<"users">, deviceId: string | undefined): Promise<void> {
  if (deviceId !== undefined && !(await ownDevice(ctx, userId, deviceId))) throw new Error("Publish from a machine signed in as you: a target runs on the machine that publishes it");
}

/** When the published commit was made: as the publisher says, never later than it reached main, nor than now. */
export function publishedCommitAt(at: number | undefined, commit: Pick<Doc<"commits">, "main_at"> | null, now: number): number | undefined {
  return at === undefined ? undefined : Math.min(at, commit?.main_at ?? now, now);
}
