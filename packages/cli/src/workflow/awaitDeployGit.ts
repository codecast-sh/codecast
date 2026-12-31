// Git commit inspection and main-branch CI lookup for Deploy's wait (awaitDeploy.ts):
// finds the commit Merge put on the default branch, checks ancestry against deploys,
// and reads main CI verdicts and where main first went red.
import { mainRedSince, type MainRedPayload } from "@codecast/shared/contracts/mainRed";
import { spawn } from "../proc.js";
import { git, gitTry } from "../wipSnapshot.js";
import { runnerCiAt, type CiGate } from "./ciGate.js";

/** How often a Deploy station asks origin again when a fetch fails, and how long it waits between. */
const FETCH_RETRY = { tries: 3, delayMs: 5000 };

/** How long one git fetch, targets read or CI read may take before the poll moves on without it. */
export const CALL_MS = 60_000;

/** Main CI on one commit: its state and the jobs that failed. */
export type MainCi = { state: "passed" | "failed" | "running" | "none"; red: string[] };

/**
 * The commit Merge put on `base` (its merge.json sha) and the change's files. A run with no merged sha, or one whose
 * sha is not on origin's `base`, merged nothing, and the stage says so at once rather than wait for a landing.
 * `known` is the change's files when the run knows them (`$change_files`, or the files merge.json names), else the
 * merged commit's own.
 */
export async function mergedCommit(cwd: string, sha: string | undefined, base: string, known?: ReadonlyArray<string>, fetch: { tries: number; delayMs: number } = FETCH_RETRY): Promise<{ sha: string; files: string[] } | { error: string; unread?: true }> {
  if (!sha?.trim()) return { error: `Nothing was merged: the run has no merged commit, so nothing goes out.` };
  // A fetch that fails says nothing about the merge: it is asked again, and then the station says it could not read
  // origin, never that nothing was merged.
  let failed: string | null = null;
  for (let i = 0; i < fetch.tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, fetch.delayMs));
    failed = await git(cwd, ["fetch", "-q", "origin", base]).then(() => null, (err) => (err instanceof Error ? err.message : String(err)).trim().split("\n").pop() || "git fetch failed");
    if (!failed) break;
  }
  if (failed) return { error: `Cannot read origin/${base} to find ${sha.trim().slice(0, 10)}: git fetch failed ${fetch.tries} times (${failed.slice(0, 200)}).`, unread: true };
  const full = (await gitTry(cwd, ["rev-parse", "-q", "--verify", `${sha.trim()}^{commit}`]))?.trim();
  if (!full || (await gitTry(cwd, ["merge-base", "--is-ancestor", full, `origin/${base}`])) === null) {
    return { error: `Nothing was merged: ${sha.trim().slice(0, 10)} is not on origin/${base}, so nothing goes out.` };
  }
  const files = known?.length ? [...known] : (await git(cwd, ["diff", "--name-only", "--no-renames", `${full}^`, full]).catch(() => "")).split("\n").filter(Boolean);
  return { sha: full, files };
}

/**
 * Whether the change on `branch` is on `base` yet, for a run's end retiring its subject (runner.ts retireSubject), which
 * may come from a flow with no Merge station. Deploy never reads it: it starts only from the merged sha (mergedCommit).
 * The commit on `base` that carries the change on `branch`: the branch itself
 * once main holds it, else the commit whose every file reads as the branch left
 * it (a squash). Null until it lands. `known` is the change's files when the run
 * knows them (`$change_files`); once main holds the branch nothing is left to
 * diff it against, so without them the tip commit's own files stand for it.
 */
export async function landedCommit(cwd: string, branch: string, base: string, known?: ReadonlyArray<string>): Promise<{ sha: string; files: string[] } | null> {
  await gitTry(cwd, ["fetch", "-q", "origin", base]);
  const upstream = `origin/${base}`;
  const tip = (await git(cwd, ["rev-parse", branch])).trim();
  const fork = (await git(cwd, ["merge-base", tip, upstream])).trim();
  const names = (from: string) => git(cwd, ["diff", "--name-only", "--no-renames", from, tip]).then((s) => s.split("\n").filter(Boolean));
  if (fork === tip) return { sha: tip, files: known?.length ? [...known] : await names(`${tip}~1`).catch(() => []) };
  const files = known?.length ? [...known] : await names(fork);
  if (!files.length) return null;
  const blob = (rev: string, f: string) => gitTry(cwd, ["rev-parse", "-q", "--verify", `${rev}:${f}`]).then((s) => s?.trim() ?? "");
  const want = await Promise.all(files.map((f) => blob(tip, f)));
  const candidates = (await git(cwd, ["log", "--reverse", "--format=%H", `${fork}..${upstream}`, "--", ...files.map((f) => `:(top,literal)${f}`)])).split("\n").filter(Boolean);
  for (const c of candidates) {
    const got = await Promise.all(files.map((f) => blob(c, f)));
    if (got.every((g, i) => g === want[i])) return { sha: c, files };
  }
  // A change replayed onto a main that moved in the same files (the merge step replays a branch onto main) has no
  // commit reading as the branch left it. It landed at the first commit that already holds all of it: merging the
  // branch into that commit changes nothing.
  for (const c of candidates) {
    const merged = await gitTry(cwd, ["merge-tree", "--write-tree", c, tip]);
    if (merged && merged.split("\n")[0].trim() === (await git(cwd, ["rev-parse", `${c}^{tree}`])).trim()) return { sha: c, files };
  }
  return null;
}

/** The commit on its default branch carrying a run's change (landedCommit on its `branch`); null if not there or unread. */
export async function landedChange(cwd: string, context: Record<string, string>): Promise<{ sha: string; files: string[] } | null> {
  if (!context["branch"]) return null;
  return landedCommit(cwd, context["branch"], context["default_branch"] || "main", (context["change_files"] || "").split(" ").filter(Boolean)).catch(() => null);
}

/** Whether a run whose landing stations are `ids` put its change on the default branch, as git reads it: a sha one of them
 *  recorded in its JSON, on origin's branch (still read after a merge took the branch away), else landedChange. */
export async function changeLanded(cwd: string, ids: readonly string[], context: Record<string, string>): Promise<boolean> {
  for (const id of ids) {
    let sha: unknown;
    try { sha = JSON.parse(context[`${id}.json`] ?? "null")?.sha; } catch {}
    if (typeof sha === "string" && sha && "sha" in (await mergedCommit(cwd, sha, context["default_branch"] || "main", [], { tries: 1, delayMs: 0 }))) return true;
  }
  return ids.length > 0 && !!(await landedChange(cwd, context));
}

/** Whether `ancestor` is in the history of `sha`, read in `cwd` (a sha this checkout lacks holds nothing). */
export async function holds(cwd: string, ancestor: string, sha: string): Promise<boolean> {
  if (ancestor === sha) return true;
  if ((await gitTry(cwd, ["cat-file", "-e", `${sha}^{commit}`])) === null) return false;
  return (await gitTry(cwd, ["merge-base", "--is-ancestor", ancestor, sha])) !== null;
}

/** A command's exit code and stdout, killed after `ms` so a hung read cannot hold the poll. */
export function within(cmd: string, args: string[], cwd: string, ms: number, env?: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "ignore"], ...(env ? { env } : {}) });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), ms);
    child.stdout.on("data", (d) => { out += d; });
    child.on("error", () => { clearTimeout(timer); resolve({ code: 1, out: "" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out }); });
  });
}

/**
 * Where main went red at or before a commit, in words. Red main's own culprit comes first (`/cli/main-red/open`,
 * oldest first): the first open on this branch that the commit's history holds, named by `mainRedSince`. When the
 * server cannot answer (an older server without the route, an error) or names none that fits (a repository it does
 * not judge), the walk back through main's CI answers instead.
 */
export async function redSinceWords(o: { base: string; open: () => Promise<MainRedPayload[] | null>; holds: (culprit: string) => Promise<boolean>; walk: () => Promise<string | null> }): Promise<string | null> {
  for (const p of (await o.open().catch(() => null)) ?? []) {
    if (p.branch === o.base && (await o.holds(p.culprit_sha))) return mainRedSince(p);
  }
  return o.walk();
}

/**
 * Where main went red: the oldest commit of the red run that main's first-parent history ends in at `sha`, looking at
 * most 30 commits back; commits with no verdict yet are passed over.
 */
export async function firstRed(cwd: string, sha: string, ciOf: (at: string) => Promise<MainCi>): Promise<string | null> {
  const shas = (await gitTry(cwd, ["rev-list", "--first-parent", "--max-count=30", sha]))?.split("\n").filter(Boolean) ?? [];
  let first: string | null = null;
  for (const c of shas) {
    const verdict = await ciOf(c);
    if (verdict.state === "passed") break;
    if (verdict.state === "failed") first = c;
  }
  return first ? first.slice(0, 7) : null;
}

type WorkflowRun = { databaseId: number; workflowDatabaseId?: number; workflowName: string; status: string; conclusion: string | null; startedAt: string };

/**
 * Main CI on a commit as a gate reads it: a runner's verdict (ciGate.ts), else the newest run of the workflow it names,
 * or of every workflow but the deploy workflows it excludes. A workflow's conclusion, not each job's, so an advisory
 * job (continue-on-error) that fails holds nothing. The red jobs are the failed jobs of the failed runs.
 */
export async function mainCiAt(cwd: string, sha: string, gate: CiGate, gh: (args: string[]) => Promise<{ code: number; out: string }> = (args) => within("gh", args, cwd, CALL_MS), show?: (sha: string) => Promise<{ code: number; out: string }>): Promise<MainCi> {
  if (gate.runner) return runnerCiAt(sha, gate.runner, show);
  const list = await gh(["run", "list", "--commit", sha, ...(gate.workflow ? ["--workflow", gate.workflow] : []), "--limit", "50", "--json", "databaseId,workflowDatabaseId,workflowName,status,conclusion,startedAt"]);
  let runs: WorkflowRun[] = [];
  try { runs = list.code === 0 ? JSON.parse(list.out) : []; } catch { /* no verdict */ }
  if (!gate.workflow && gate.exclude?.length) {
    // A run names its workflow by id; the workflow list maps each id to the file deploy.toml names.
    const wf = await gh(["workflow", "list", "--all", "--json", "id,path"]);
    let flows: Array<{ id: number; path: string }> = [];
    try { flows = wf.code === 0 ? JSON.parse(wf.out) : []; } catch { /* none to drop */ }
    const dropped = new Set(flows.filter((f) => gate.exclude!.some((x) => f.path === x || f.path.endsWith(`/${x}`))).map((f) => f.id));
    runs = runs.filter((r) => r.workflowDatabaseId === undefined || !dropped.has(r.workflowDatabaseId));
  }
  const newest = new Map<string, WorkflowRun>();
  for (const r of runs) if (!newest.has(r.workflowName) || newest.get(r.workflowName)!.startedAt < r.startedAt) newest.set(r.workflowName, r);
  if (!newest.size) return { state: "none", red: [] };
  const failed = [...newest.values()].filter((r) => r.status === "completed" && !["success", "skipped", "neutral"].includes(r.conclusion ?? ""));
  if (failed.length) {
    const red: string[] = [];
    for (const r of failed) {
      const jobs = await gh(["run", "view", String(r.databaseId), "--json", "jobs", "--jq", ".jobs[] | select(.conclusion == \"failure\") | .name"]);
      const names = jobs.code === 0 ? jobs.out.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      red.push(...(names.length ? names : [r.workflowName]));
    }
    return { state: "failed", red };
  }
  return { state: [...newest.values()].some((r) => r.status !== "completed") ? "running" : "passed", red: [] };
}
