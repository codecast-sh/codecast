// The change a flow's run works on, as its run directory holds it
// (docs/architecture/flows.md FL4): written by `cast flow run` before the run
// starts, read by the runner as the run's first variables. Kept apart from
// flowChange.ts so the runner reads it without loading the freeze.
import type { SessionEdits } from "../land/attribute.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import type { RunLive } from "./liveRuns.js";
import type { UnpushedCommit } from "./unpushedCommits.js";
import { lineRunsRoot } from "./runDirs.js";

export type FrozenChange = {
  source: "session" | "branch" | "task" | "pr" | "checkout";
  /** The session whose edits these are (its codecast id when it syncs). */
  session?: string;
  /** That session's full conversation id: the run's subject, which hears what each stage found (flows.md FL4). */
  conversation?: string;
  /** The globs the change was cut to (`--only`), so a refreeze cuts it the same way. */
  only?: string[];
  /** The commit message title the change was frozen under. */
  title?: string;
  /** The commit the change sits on: the fetched upstream it was replayed onto, else the checkout's HEAD. */
  base: string;
  tip: string;
  /** Origin's tip of the branch when the change was last frozen, if origin has it: origin holds a fix only once it
   *  moves off this, so a copy pushed before a local rebase never replaces the change. */
  remote_tip?: string;
  /** A change frozen again from a checkout carries what its subject left in the run's worktree on top of the freeze
   *  (refreezeSessionChange): the freeze's own tip, under it, so the next refreeze carries it too. */
  frozen_tip?: string;
  /** The files that carry changes over `frozen_tip`. Kept apart from `paths`, which a checkout's refreeze reads from the shared checkout. */
  carried?: string[];
  /** When the change was last frozen (ms; writeFrozenChange stamps it): what this checkout fetched of the branch after it is news. */
  frozen_at?: number;
  /**
   * Set when the change could not be replayed onto upstream, so it stays on HEAD, behind that upstream commit: it
   * `conflict`s there in `conflicts`, or the checkout's history is `unreplayable` (a merge commit). `reason` says it whole.
   */
  behind?: { upstream: string; why: "conflict" | "unreplayable"; conflicts: string[]; reason: string };
  /** Set when that upstream commit already holds every file of the change at its frozen content: nothing is left to land. */
  landed?: string;
  /** The checkout's own unpushed commits the change carries under its files, newest first (unpushedCommits.ts). */
  unpushed?: UnpushedCommit[];
  branch: string;
  worktree: string;
  paths: string[];
  /** Files another session also wrote that go in whole, carrying its edits too, with why they could not be cut to this session's own lines (ownLines.ts). */
  shared: Array<{ path: string; also: string[]; why?: string }>;
  /** Files the session wrote that stay out: credentials, with why. */
  held: Array<{ path: string; why: string }>;
  /** Changed files the session touched that the change leaves out on purpose (outside --only, another run's, not cut to its own), with why, so none goes missing unsaid. */
  left_out?: Array<{ path: string; why: string }>;
  /** A checkout's change: the session that wrote each file, which hears findings that name it. A file no session's edit names has no entry. */
  writers?: Record<string, { conversation: string; session: string }>;
  /** The run works on another machine (`cast flow run --device`): the branch is on origin, and the run fetches it again
   *  after each fix rather than reading the subject's checkout, which is not on that machine. */
  pushed?: boolean;
  /** Set on a placed change whose flow lands it (originBranch.ts landsBranch): the run's machine reads the graph from a stored copy that no longer says so. */
  lands?: boolean;
  /** The change's own record, `chg-N` (docs/architecture/changes.md CH11), when the server keeps one. */
  change?: string;
  /** The run a placed change belongs to, on both machines, which `cast flow refreeze <run>` names. */
  run?: string;
};

const CHANGE_FILE = "change.json";
/** The run's worktree as a git tree when a brief last went out (flowChange.ts snapshotRunTree). */
export const BRIEF_TREE = "brief-tree";
/** Where files the session left in the run's worktree that the change holds out are kept, so the next stage checks the change alone. */
export const heldDir = (runDir: string) => path.join(runDir, "held");

/** git's old value for a branch that must not exist yet: the run's branch can be gone with its worktree's directory. */
export const NO_BRANCH = "0".repeat(40);

/** Put held files back in the run's worktree from the run's directory, when the reset that followed setHeldAside failed. */
export function restoreHeld(tree: string, runDir: string, held: FrozenChange["held"]): void {
  for (const { path: p } of held) {
    const from = path.join(heldDir(runDir), p);
    if (!fs.existsSync(from)) continue;
    fs.mkdirSync(path.dirname(path.join(tree, p)), { recursive: true });
    fs.copyFileSync(from, path.join(tree, p));
    fs.rmSync(from, { force: true });
  }
}

/** Move the files a carry held out from the run's worktree into the run's directory (heldDir), before the reset. */
export function setHeldAside(tree: string, runDir: string, held: FrozenChange["held"]): void {
  for (const { path: p } of held) {
    const from = path.join(tree, p);
    if (!fs.existsSync(from)) continue;
    const to = path.join(heldDir(runDir), p);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    fs.rmSync(from, { force: true });
  }
}

/** Whether `ref` (a codecast id, its 7-character short id, or the agent's own session id) names this session. */
export function sessionMatches(s: Pick<SessionEdits, "conversationId" | "sessionId">, ref: string): boolean {
  const r = ref.trim();
  if (!r) return false;
  if (s.sessionId === r) return true;
  const conv = s.conversationId ?? "";
  return !!conv && (conv === r || (r.length >= 7 && conv.startsWith(r)));
}

/**
 * Why a changed file the session touched stays out of its change (FrozenChange.left_out): a run that listed 5 files
 * where the session changed 6 said nothing about the sixth (jx7d9jd, Dec 16). `named`: the change's --only list (or
 * none) takes it; `claimedBy`: the other live run of the session that froze it.
 */
export function leftOutWhy(named: boolean, claimedBy: string | null): string {
  if (!named && claimedBy) return `${claimedBy} of this session froze it, so it ships there; name it with --only to move it into this change`;
  if (!named) return "--only does not name it";
  return "its last commit came after this session's last edit of it, and its uncommitted lines cannot be told apart as this session's (another session wrote it since, or this session's edits do not replay onto it); commit it on the branch and run with --branch to ship it";
}

/** Why a file saved while a command of the session's ran stays out: the save alone does not show the command wrote it (attribute.ts). */
export const UNPROVEN = "it changed while a command this session ran was running, and nothing shows that command wrote it; if it did, name the file's exact path with --only";

/** Whether `root` is a linked worktree rather than a repository's main checkout. */
export const isLinkedTree = (root: string): boolean => fs.statSync(path.join(root, ".git"), { throwIfNoEntry: false })?.isFile() === true;

/**
 * In a linked worktree, each changed file the change neither holds nor has `said` stays out of, with why: the tree is
 * the work's own, so a file nobody names is most likely the session's, written by a script no record credits (the first
 * start of chg-280 held two test files and said nothing of the sources). A shared checkout holds everyone's work, so
 * there it names none.
 */
export function unnamedHere(root: string, changed: string[], said: ReadonlySet<string>, writerOf: (path: string) => string | null): Array<{ path: string; why: string }> {
  if (!isLinkedTree(root)) return [];
  return changed.filter((p) => !said.has(p)).sort().map((p) => {
    const by = writerOf(p);
    return { path: p, why: by ? `session ${by} edited it, not this one; if it belongs to this change, name its exact path with --only` : "it changed in this worktree and no edit or command of this session's is known to have written it; if it belongs to this change, name its exact path with --only" };
  });
}

/** What a refreeze held out of the change and set aside, said to the session in its next brief; empty when nothing. */
export function heldWords(runDir: string, held: Array<{ path: string; why: string }>): string {
  if (!held.length) return "";
  return `Held out of the change and moved from the run's worktree to ${heldDir(runDir)}: ${held.map((h) => `${h.path} (${h.why})`).join("; ")}`;
}

/**
 * The files a branch changes against the repository's main line: `git diff --name-only <merge-base>..<branch>`,
 * where main is origin's HEAD, else origin/main, origin/master, main or master. Empty when none of that can be read,
 * which a station gated on paths (when=) reads as unknown, so it runs.
 */
export function branchChangePaths(top: string, branch: string): string[] {
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", top, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const head = git("symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  const main = [head, "origin/main", "origin/master", "main", "master"].find((b) => b && b !== branch && git("rev-parse", "--verify", "--quiet", b) !== null);
  const base = main ? git("merge-base", main, branch) : null;
  const out = base ? git("diff", "--name-only", `${base}..${branch}`) : null;
  return out ? out.split("\n").filter(Boolean) : [];
}

/**
 * Leave the change where the run's stations read it: `$run_dir/change.json`, stamped with when (`frozen_at`). A
 * change written afresh (a run's start, or a refreeze that took the session's edits) ends any brief's record of the
 * worktree: a run directory is reused by the next run of the same flow and task, and a record from a stopped attempt
 * would carry its stations' output.
 */
export function writeFrozenChange(runDir: string, change: FrozenChange): string {
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, CHANGE_FILE);
  fs.rmSync(path.join(runDir, BRIEF_TREE), { force: true });
  fs.writeFileSync(file, JSON.stringify({ ...change, frozen_at: Date.now() }, null, 2) + "\n");
  return file;
}

/** The change a run's directory holds, or null. */
export function readFrozenChange(runDir: string | undefined): FrozenChange | null {
  if (!runDir) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(runDir, CHANGE_FILE), "utf-8")) as FrozenChange;
  } catch {
    return null;
  }
}

/**
 * The files other live runs of the same session froze from this checkout (their change.json beside `runDir` in the
 * checkout's run dirs, runDirs.ts). A run is live while its worktree is on disk: the daemon's worktree sweep removes a
 * run's tree once the server lists no live run working in it (worktreeGc.ts), so this needs no server call, and a run
 * that just ended keeps its files for the few minutes until the sweep. A run placed on another machine has no tree
 * here: `placedLive` asks the server about it, and an answer that cannot be read counts as live, since a file held out
 * is said while one taken from it lands unfinished. Each file maps to the run that froze it (its run dir's name), so a
 * refreeze that leaves one out can say where it went.
 */
export async function claimedByOtherRuns(root: string, runDir: string, change: Pick<FrozenChange, "session" | "conversation" | "branch">, placedLive: RunLive = async () => null): Promise<Map<string, string>> {
  const { runWorktreePath } = await import("./subjectStation.js");
  const { YOUNG_TREE_MS } = await import("./runBranch.js");
  const runs = lineRunsRoot(root);
  const claimed = new Map<string, string>();
  let dirs: string[];
  try { dirs = fs.readdirSync(runs); } catch { return claimed; }
  for (const d of dirs) {
    const dir = path.join(runs, d);
    if (path.resolve(dir) === path.resolve(runDir)) continue;
    const mine = (other: FrozenChange | null): other is FrozenChange => !!other && other.source === "session" && other.branch !== change.branch
      && (change.conversation ? other.conversation === change.conversation : !!change.session && other.session === change.session);
    const here = readFrozenChange(dir);
    const placed = readPlacedChange(dir);
    const live = [
      ...(mine(here) && !here.pushed && (await runWorktreePath(root, here.worktree)) ? [here] : []),
      // Its run's id is recorded once the run exists; until then a fresh record is a run on its way.
      ...(mine(placed) && (placed.run ? (await placedLive(placed.run)) !== false : Date.now() - fs.statSync(path.join(dir, PLACED_CHANGE_FILE)).mtimeMs < YOUNG_TREE_MS) ? [placed] : []),
    ];
    for (const other of live) for (const p of [...other.paths, ...(other.carried ?? [])]) claimed.set(p, d);
  }
  return claimed;
}

/** Where the asking machine keeps a change it placed on another machine (placedChange.ts), apart from change.json, which a run here reads as its own. */
const PLACED_CHANGE_FILE = "placed-change.json";

export function writePlacedChange(runDir: string, change: FrozenChange): string {
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, PLACED_CHANGE_FILE);
  fs.writeFileSync(file, JSON.stringify(change));
  return file;
}

export function readPlacedChange(runDir: string): FrozenChange | null {
  try { return JSON.parse(fs.readFileSync(path.join(runDir, PLACED_CHANGE_FILE), "utf-8")) as FrozenChange; } catch { return null; }
}

/** How the run takes the subject's fix back, as the briefs say it ($change_return): its edits, or the branch it names. */
export function changeReturnWords(change: Partial<FrozenChange>, checkout?: string): string {
  // A placed run (cast flow run --device) cannot read the subject's checkout: the subject freezes its edits again itself,
  // onto the run's branch without touching the shared tree, its index or HEAD, and pushes it for the run to fetch.
  if (change.pushed && change.source === "session") return `This run works on another machine, so it cannot read your edits: when the fix is in place, run \`cast flow refreeze ${change.run ?? "<run id>"}\` in this checkout (it commits your edits to the run's branch ${change.branch} without switching or touching this tree, and pushes it), then end your turn; the run fetches the branch again`;
  if (change.pushed && change.source !== "pr") return `This run works on another machine: commit the fix to branch ${change.branch} in a checkout where that branch is checked out (its own worktree, never by switching a shared tree) and push it (git push origin ${change.branch}); when you end your turn the run fetches that branch again`;
  if (change.source === "pr") return `Push the fix to the pull request's branch ${change.branch}; when you end your turn the run fetches that branch again`;
  if (change.source === "branch" || change.source === "task") return `Commit the fix to branch ${change.branch} and push it (with --force-with-lease if you rebased it), since the run may be on another machine and read the branch from origin; when you end your turn the run reads that branch again`;
  // The checkout the change was frozen from, which a session running in another checkout would not guess (ct-115163).
  const at = checkout ? ` in ${checkout}` : "";
  if (change.source === "checkout") return `When you end your turn the run freezes the shared checkout's change${at} again, your edits included`;
  return `When you end your turn the run freezes this session's edits${at} again`;
}

/** One line on a change left behind upstream, or null when it sits on upstream. */
export function behindWords(change: Pick<FrozenChange, "behind">): string | null {
  const b = change.behind;
  if (!b) return null;
  const at = `upstream ${b.upstream.slice(0, 10)}`;
  return b.why === "conflict"
    ? `the change conflicts with ${at} in ${b.conflicts.join(", ") || "its files"}, so it runs on this checkout's HEAD; Ship's rebase hands the conflict back`
    : `the change could not be replayed onto ${at} (${b.reason}), so it runs on this checkout's HEAD`;
}

/** The variables a run starts with when a change was frozen for it: every station works on that change. `checkout` is
 *  the checkout the run works from, where a change of uncommitted edits was frozen and is frozen again. */
export function frozenChangeContext(runDir: string | undefined, checkout?: string): Record<string, string> {
  if (!runDir) return {};
  try {
    const change = JSON.parse(fs.readFileSync(path.join(runDir, CHANGE_FILE), "utf-8")) as Partial<FrozenChange>;
    if (!change.worktree || !change.branch) return {};
    return {
      worktree: change.worktree,
      branch: change.branch,
      ...(change.session ? { change_session: change.session } : {}),
      ...(change.conversation ? { change_conversation: change.conversation } : {}),
      // No paths is a change whose files were not read: left unset, so `touches` reads it as unknown.
      ...(change.paths?.length ? { change_files: [...new Set([...change.paths, ...(change.carried ?? [])])].join(" ") } : {}),
      // Where a reviewer's diff starts: a session's change sits on the upstream it was cut onto, which the local default branch may lag.
      ...((change.source === "session" || change.source === "checkout") && change.base ? { diff_base: change.base } : {}),
      change_return: changeReturnWords(change, checkout),
      // A change of uncommitted edits is frozen from the edits alone, so a fix the session commits is gone from them.
      // Only the personal flow's briefs read it ($change_keep); empty for a change on a branch.
      ...(change.source === "session" || change.source === "checkout" ? { change_keep: `Leave the fix as uncommitted edits in ${checkout ?? "this checkout"}, and do not commit or push it: the run commits it itself, and a fix you commit is one it cannot take.` } : {}),
    };
  } catch {
    return {};
  }
}
