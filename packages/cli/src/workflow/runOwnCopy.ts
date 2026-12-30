/**
 * A change run takes the worktree it made away when it ends, on a machine whose hold keeps every worktree (ct-120191).
 * Without it, copies of the code fill such a machine: the hold keeps every one a run ever made.
 * workspace/ownCopy.ts decides and removes; this file says which copies are a run's own and what holds for them:
 *
 *   - the run marked the copy when it made it (markRunCopy), with its acquire's proof that git made the folder then. One
 *     that was there already has no marker of this run, though an acquire may have made a record for it
 *   - every commit it stood on is on GitHub; one only this machine has keeps it
 *   - its branch stays, so whoever wants the change checked out again gets the same content
 *
 * Only a run that is over for good asks (runOver). One that failed can be resumed, and keeps its copy.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { c } from "../colors.js";
import { execFileSync } from "../proc.js";
import type { MadeTree } from "../workspace/madeTree.js";
import { type HiddenProcess, markOwnCopy, mayPassOver, type OwnCopyResult, removeOwnCopy } from "../workspace/ownCopy.js";

/**
 * The machines this is allowed on, by device id; any other keeps every copy. Those kept for records are not here, and
 * ownCopy.ts refuses one reserved for them even if it were: only a person may decide to remove anything there.
 */
export const RUN_COPY_MACHINES: readonly string[] = [
  "8add88ce1a34563d", "f110228ec6802f13", "1d8db5f73eb9c5fb",
  "39fb0c61ff273cac", "7f94270a7fb94851", "dc9e8d1906e51f07",
  "4423107d4e249fcd", "20e8cf341cfe26a2", "ef88ddfcedb6c683",
  "fca1cbc851f02a7e",
];

/** Where a run's marker lies: in the repository's git folder, outside every worktree, one per run. */
export function runCopyRecord(cwd: string, runId: string): string {
  const common = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return path.join(common, "codecast", "run-copies", `${runId.replace(/[^A-Za-z0-9_-]+/g, "-")}.json`);
}

export interface MadeCopy { tree: string; made: MadeTree }

/** The worktree `cast ws acquire --json` says it had git make, with its proof. Null for one that was there already. */
export function madeCopy(out: string): MadeCopy | null {
  for (const text of out.trim().split("\n").reverse()) {
    try {
      const { path: tree, made } = JSON.parse(text) as { path?: unknown; made?: Partial<MadeTree> };
      return typeof tree === "string" && typeof made?.id === "string" && typeof made.at === "string" ? { tree, made: { id: made.id, at: made.at } } : null;
    } catch {}
  }
  return null;
}

/** Marks a worktree as made by this run. A run goes on without its marker: its copy then stays. */
export function markRunCopy(cwd: string, runId: string | undefined, copy: MadeCopy | null): void {
  if (!runId || !copy) return;
  try {
    markOwnCopy(runCopyRecord(cwd, runId), { run: runId, ...copy });
  } catch (err) {
    console.error(`${c.yellow}Could not mark worktree ${path.basename(copy.tree)} as this run's own, so it will stay: ${(err as Error).message.split("\n")[0]}${c.reset}`);
  }
}

/**
 * Whether a run is over for good, so nothing will ask for its worktree again: it reached its end, and its landing step
 * did not fail on the way there, since "Rebase and land" takes such a run up again (convex workflow_runs landAgainCore).
 */
export function runOver(outcome: string | undefined, outcomes: Record<string, string>): boolean {
  return outcome === "completed" && !["ship", "merge"].some((id) => outcomes[id] !== undefined && outcomes[id] !== "success");
}

/** A machine's own CI runs beside its runs, as users that cannot enter this user's home, in slices only root can fill. */
const CI_SLICE = /^\/(ownci|owncipg)\.slice\//;
export function mayPassOverForRun(p: HiddenProcess, me: number, homeMode: number): boolean {
  if (mayPassOver(p, me)) return true;
  const at = (p.cgroup ?? "").split("\n").find((l) => l.startsWith("0::"))?.slice(3) ?? "";
  return p.uid !== null && p.uid !== me && (homeMode & 0o007) === 0 && CI_SLICE.test(at);
}

/** Removes the worktree the run made, or says why it stays. Null when the run has no marker, so there is nothing of its own. */
export async function removeRunCopy(cwd: string, runId: string, tree: string, deps: Parameters<typeof removeOwnCopy>[3] = {}): Promise<OwnCopyResult | null> {
  const record = runCopyRecord(cwd, runId);
  if (!fs.existsSync(record)) return null;
  // CI's users are passed over only for a copy inside a home that is closed to them.
  const home = fs.realpathSync(os.homedir());
  const mode = tree.startsWith(`${home}/`) ? fs.statSync(home).mode : 0o777;
  const me = os.userInfo().uid;
  return removeOwnCopy(record, runId, RUN_COPY_MACHINES, { passOver: (p) => mayPassOverForRun(p, me, mode), ...deps });
}
