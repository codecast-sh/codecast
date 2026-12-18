// The waiting half of Land as a merge queue (ct-112403, step 1 of 4; the design is https://codecast.sh/a/E5J8l4xfbdaG),
// ported from Union's batch landing (union-mobile line.ts batchMates and landBatch, ct-111988).
//
// The Land holding the repository's lease (the holder) will take the changes waiting behind it in line (its mates),
// stack them on its own rebased tip and land them on one CI run. For that, a Land (`cast ship land`, mergeStation.ts)
// that has to wait leaves what it would land where a holder can take it: its checked and reviewed head pushed to
// land/<runId>, and a LandingNote naming that sha on its place in line (`cast repo leases` shows it). A holder that
// lands it carries the change's last commit with the run's Codecast-Run trailer; one that finds it the first red in
// its batch leaves the CI brief as the message of a marker commit pushed to land-red/<runId>. So while it waits the Land
// looks for both on origin: its trailer on the default branch means it landed (exit 0, its before-merge steps went out
// with the holder's batch), and a marker means CI went red on it (exit 7 with the marker's brief). Nothing batches
// yet: until a holder does, a Land that gets the lease lands its own change exactly as before.
//
// Every commit Land itself pushes onto the default branch carries the same trailer on its last commit
// (withRunTrailer), added at Land's rebase, before CI and the before-merge steps, so the commit CI judged is the one
// that lands, and a run that finds its trailer on main knows it landed, whoever pushed it.
import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { fetchOrigin, type Exec } from "../lineMerge.js";
import { mergeTree } from "./gitMergeTree";

export const RUN_TRAILER = "Codecast-Run";
/** Where a waiting Land's head sits for a holder to stack. landingCi.ts pushes a holder's own tip under the same name
 *  for its CI run: a run is either waiting or holding, never both. */
export const landBranch = (runId: string) => `land/${runId}`;
/** Where a holder leaves a waiting Land the brief of a batch that went red on it: a marker commit whose parent is the
 *  stacked commit CI read red, and whose message is the brief. */
export const redBranch = (runId: string) => `land-red/${runId}`;

/** What a Land waiting in line would land, left on its place for the holder to read (Union's LandingNote): the run,
 *  its task, the branch on origin that holds the commit, and the commit, the run's checked and reviewed head. */
export type LandingNote = { v: 1; run: string; task?: string; branch: string; sha: string };

/** How often a waiting Land looks on origin for its landing or a red marker: one ls-remote a look, and a fetch of the
 *  default branch only when it moved. The line is asked every 5 s; looking that often would be a fetch per landing. */
export const LINE_CHECK_MS = 30_000;

/** How the wait ended without the lease: `landed` as the commit on the default branch carrying the run (`from` is where
 *  the change's commits start below it), or `red` with the brief CI's verdict left for it. */
export type LineOutcome = { landed: string; from: string } | { red: string };

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);
const tail = (text: string) => lines(text).slice(-3).join(" | ");
const short = (sha: string) => sha.slice(0, 10);

/** The runs a commit's Codecast-Run trailers name. */
function runsOf(exec: Exec, at: string, rev: string): string[] {
  const r = exec("git", ["log", "-1", `--format=%(trailers:key=${RUN_TRAILER},valueonly,separator=%x20)`, rev], at);
  return r.status === 0 ? r.stdout.split(/\s+/).filter(Boolean) : [];
}

/** The tree's HEAD with `runId`'s trailer on its message: amended when it lacks one (its tree, parents and author kept),
 *  as it is when it has it (a rebase keeps the message, so a later round finds it already there). The amend keeps the
 *  commit's committer and date too, and runs no hook, so the same commit marked again (a retry, another machine) is
 *  the same sha: a CI pass of it still counts, and a holder that marks a mate gets the commit the mate would. */
export function withRunTrailer(exec: Exec, at: string, runId: string): { sha: string } | { failed: string } {
  const git = (...a: string[]) => exec("git", a, at);
  if (runsOf(exec, at, "HEAD").includes(runId)) return { sha: git("rev-parse", "HEAD").stdout.trim() };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "land-trailer-"));
  try {
    const file = path.join(scratch, "message");
    const msg = git("log", "-1", "--format=%B", "HEAD");
    if (msg.status !== 0) return { failed: tail(msg.stderr) };
    fs.writeFileSync(file, msg.stdout);
    const added = git("interpret-trailers", "--in-place", "--if-exists", "addIfDifferent", "--trailer", `${RUN_TRAILER}: ${runId}`, file);
    if (added.status !== 0) return { failed: tail(added.stderr) };
    const who = git("log", "-1", "--date=raw", "--format=%cn%x00%ce%x00%cd", "HEAD").stdout.trim().split("\0");
    if (who.length !== 3) return { failed: `the committer of ${short(git("rev-parse", "HEAD").stdout.trim())} could not be read` };
    const [name, email, date] = who;
    const amended = exec("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--amend", "--no-verify", "--allow-empty", "--cleanup=verbatim", "-F", file], at,
      { GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date });
    if (amended.status !== 0) return { failed: tail(amended.stderr || amended.stdout) };
    return { sha: git("rev-parse", "HEAD").stdout.trim() };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The commit on `target` past `since` whose trailer names `runId`; null when none does. */
export function landedByRun(exec: Exec, at: string, target: string, since: string, runId: string): string | null {
  const r = exec("git", ["log", `--format=%H %(trailers:key=${RUN_TRAILER},valueonly,separator=%x20)`, target, ...(since ? [`^${since}`] : [])], at);
  if (r.status !== 0) return null;
  for (const line of lines(r.stdout)) {
    const [sha, ...runs] = line.split(/\s+/);
    if (runs.includes(runId)) return sha;
  }
  return null;
}

/**
 * A Land's watch over origin while it waits in line, `whileWaiting` handed to holdRepoLease: the first time it is told
 * to wait it pushes `head` to land/<runId> and gives the line the note; then, at most every `checkMs`, it looks for its
 * landing and a red marker (`check`), and leaves the line when it finds one (`outcome` says which). `cleanup` takes
 * land/<runId> off origin once the run no longer waits: it landed, failed, or gave up its place.
 */
export function waitingLanding(o: { exec: Exec; cwd: string; runId: string; into: string; head: string; task?: string; log: (line: string) => void; checkMs?: number; now?: () => number }) {
  const git = (...a: string[]) => o.exec("git", a, o.cwd);
  const now = o.now ?? Date.now;
  const branch = landBranch(o.runId), red = redBranch(o.runId);
  const target = `origin/${o.into}`;
  // Where the change's commits start: a holder lands them above it, so the trailer is looked for only past it.
  const since = git("merge-base", o.head, target).stdout.trim();
  const count = Number(git("rev-list", "--count", `${since}..${o.head}`).stdout.trim()) || 1;
  let noted = false, onOrigin = false, waited = false, searched = "", lastLook = -Infinity, told = "";
  let outcome: LineOutcome | null = null;
  const say = (line: string) => { if (line !== told) { told = line; o.log(line); } };

  /** The brief a red marker holds for this run, taken off origin once read; null when the marker is about another
   *  head of the run (an older attempt's), which is taken off too. A marker is this head's when the commit CI read red
   *  is the head itself, or carries this run's trailer and already holds every edit of the head (merging the head into
   *  it changes nothing): a stack an older attempt of the run went red in lacks what this head changed since. */
  const readRed = (): string | null => {
    const local = `refs/codecast/${red}`;
    const fetched = git("fetch", "-q", "--no-write-fetch-head", "origin", `+refs/heads/${red}:${local}`);
    if (fetched.status !== 0) { say(`a red marker for this landing is on origin's ${red}, but it could not be fetched: ${tail(fetched.stderr)}`); return null; }
    const parent = git("rev-parse", "--verify", "-q", `${local}^`).stdout.trim();
    const holdsHead = () => {
      const merged = mergeTree(o.exec, o.cwd, parent, o.head, since ? { mergeBase: since } : {});
      return !!merged && !merged.conflicts.length && merged.tree === git("rev-parse", `${parent}^{tree}`).stdout.trim();
    };
    const ours = !!parent && (parent === o.head || (runsOf(o.exec, o.cwd, parent).includes(o.runId) && holdsHead()));
    const brief = git("log", "-1", "--format=%B", local).stdout.trim();
    git("update-ref", "-d", local);
    git("push", "-q", "--no-verify", "origin", "--delete", red);
    if (!ours) o.log(`took a red marker off ${red} that is about another commit than ${short(o.head)}`);
    return ours && brief ? brief : null;
  };

  /** Look on origin now (`force`), or when `checkMs` has passed since the last look. */
  const check = (force = false): LineOutcome | null => {
    if (outcome) return outcome;
    if (!force && now() - lastLook < (o.checkMs ?? LINE_CHECK_MS)) return null;
    lastLook = now();
    const remote = git("ls-remote", "origin", `refs/heads/${o.into}`, `refs/heads/${red}`, `refs/heads/${branch}`);
    if (remote.status !== 0) { say(`could not look at origin for this landing (${tail(remote.stderr)}); looking again later`); return null; }
    const refs = new Map(lines(remote.stdout).map((l) => { const [sha, ref] = l.split(/\s+/); return [ref, sha] as const; }));
    // An earlier visit of the run that kept its place (exit 4) left its head there: this visit takes it away.
    if (refs.has(`refs/heads/${branch}`)) onOrigin = true;
    if (refs.has(`refs/heads/${red}`)) {
      const brief = readRed();
      if (brief) {
        if (o.task) o.exec("cast", ["task", "comment", o.task, brief, "-t", "blocker"], o.cwd);
        return (outcome = { red: brief });
      }
    }
    const tip = refs.get(`refs/heads/${o.into}`);
    if (!tip || tip === searched) return null;
    if (git("rev-parse", "-q", "--verify", `${tip}^{commit}`).status !== 0) {
      const f = fetchOrigin(o.exec, o.cwd, [o.into]);
      if (f.status !== 0) { say(`git fetch origin ${o.into} failed (${tail(f.stderr)}); looking again later`); return null; }
    }
    searched = tip;
    const landed = landedByRun(o.exec, o.cwd, tip, since, o.runId);
    if (!landed) return null;
    const below = git("rev-parse", "-q", "--verify", `${landed}~${count}`).stdout.trim();
    return (outcome = { landed, from: below || `${landed}^` });
  };

  const whileWaiting = async (): Promise<{ note: string } | { leave: string } | void> => {
    waited = true;
    const found = check();
    if (found) return { leave: "landed" in found ? `${short(o.head)} landed as ${short(found.landed)}` : `CI went red on ${short(o.head)} in a batch ahead of it` };
    if (noted) return;
    noted = true;
    const push = git("push", "-q", "--no-verify", "--force", "origin", `${o.head}:refs/heads/${branch}`);
    if (push.status !== 0) { o.log(`could not push ${short(o.head)} to ${branch} for the landing ahead to take (${tail(push.stderr)}); it waits to land alone`); return; }
    onOrigin = true;
    const note: LandingNote = { v: 1, run: o.runId, ...(o.task ? { task: o.task } : {}), branch, sha: o.head };
    return { note: JSON.stringify(note) };
  };

  return {
    check,
    whileWaiting,
    /** Whether the run was ever told to wait: only then can a holder have landed it before it got the lease. */
    waited: () => waited,
    outcome: () => outcome,
    cleanup: () => {
      if (!onOrigin) return;
      onOrigin = false;
      git("push", "-q", "--no-verify", "origin", "--delete", branch);
    },
  };
}
