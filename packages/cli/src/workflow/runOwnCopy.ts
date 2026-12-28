/**
 * A change run takes the worktree it made away when it ends, on a machine whose hold keeps every worktree (ct-120191).
 * Without it, copies of the code fill such a machine: the hold keeps every one a run ever made.
 * workspace/ownCopy.ts decides and removes; this file says which copies are a run's own and what holds for them:
 *
 *   - the run marked the copy when it made it (markRunCopy). One that was there already has no marker of this run
 *   - every commit it stood on is on GitHub: the marker names no branch and no commit of the run's that could stand in
 *   - its branch stays, so whoever wants the change checked out again gets the same content
 *   - an ignored file may go when the main checkout holds the same one, as the .env files the setup copies do
 *
 * Only a run that is over for good asks (runOver). One that failed can be resumed, and keeps its copy.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { c } from "../colors.js";
import { execFileSync } from "../proc.js";
import { type CopyRules, type HiddenProcess, markOwnCopy, mayPassOver, type OwnCopyResult, removeOwnCopy } from "../workspace/ownCopy.js";

/** The machines this is allowed on, by device id. Those kept for records are not here. */
export const RUN_COPY_MACHINES: readonly string[] = [
  "8add88ce1a34563d", "f110228ec6802f13", "1d8db5f73eb9c5fb",
  "39fb0c61ff273cac", "7f94270a7fb94851", "dc9e8d1906e51f07",
  "4423107d4e249fcd", "20e8cf341cfe26a2", "ef88ddfcedb6c683",
];

const RULES: CopyRules = {
  machines: RUN_COPY_MACHINES,
  // A reservation says what a machine is used for; only one for keeping records is about what lies on it.
  blocks: (purpose) => /\brecords?\b/i.test(purpose),
  sameInMain: true,
  stashes: true,
};

/** Where a run's marker lies: in the repository's git folder, outside every worktree, one per run. */
export function runCopyRecord(cwd: string, runId: string): string {
  const common = execFileSync("git", ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return path.join(common, "codecast", "run-copies", `${runId.replace(/[^A-Za-z0-9_-]+/g, "-")}.json`);
}

/** Whether `cast ws acquire --json` says it made the worktree, and where. Null for one that was there already. */
export function madeCopy(out: string): string | null {
  for (const text of out.trim().split("\n").reverse()) {
    try {
      const said = JSON.parse(text) as { created?: unknown; path?: unknown };
      return said.created === true && typeof said.path === "string" ? said.path : null;
    } catch {}
  }
  return null;
}

/** Marks the worktree `tree` as made by this run. A run goes on without its marker: its copy then stays. */
export function markRunCopy(cwd: string, runId: string | undefined, tree: string | null): void {
  if (!runId || !tree) return;
  try {
    markOwnCopy(runCopyRecord(cwd, runId), { run: runId, tree });
  } catch (err) {
    console.error(`${c.yellow}Could not mark worktree ${path.basename(tree)} as this run's own, so it will stay: ${(err as Error).message.split("\n")[0]}${c.reset}`);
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
export function removeRunCopy(cwd: string, runId: string, tree: string, deps: Parameters<typeof removeOwnCopy>[2] = {}): OwnCopyResult | null {
  const record = runCopyRecord(cwd, runId);
  if (!fs.existsSync(record)) return null;
  // CI's users are passed over only for a copy inside a home that is closed to them.
  const home = fs.realpathSync(os.homedir());
  const mode = tree.startsWith(`${home}/`) ? fs.statSync(home).mode : 0o777;
  const me = os.userInfo().uid;
  return removeOwnCopy(record, runId, { passOver: (p) => mayPassOverForRun(p, me, mode), ...deps }, RULES);
}
