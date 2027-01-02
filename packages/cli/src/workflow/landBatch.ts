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
import { fetchOrigin, notHeld, type Exec } from "../lineMerge.js";
import { within } from "../land/repoLease.js";
import { mergeTree } from "./gitMergeTree";
import type { CheckCi } from "./checkCi";
import type { QuickJudge, QuickRed } from "./quickTests";
import { GIT_PUSH } from "../gitPush";

export const RUN_TRAILER = "Codecast-Run";
/** Where a waiting Land's head sits for a holder to stack. landingCi.ts pushes a holder's own tip under the same name
 *  for its CI run: a run is either waiting or holding, never both. */
export const landBranch = (runId: string) => `land/${runId}`;
/** The commit a holder is landing, its batch included, from when it has decided on it until its turn ends (nameTop): what a
 *  landing behind it is tested on top of (trainCi.ts). land/<runId> is gone once CI answered, and never there without a run. */
export const topBranch = (runId: string) => `land-top/${runId}`;
/** Where a holder leaves a waiting Land the brief of a batch that went red on it: a marker commit whose parent is the
 *  stacked commit CI read red, and whose message is the brief. */
export const redBranch = (runId: string) => `land-red/${runId}`;

/** What a Land waiting in line would land, left on its place for the holder to read (Union's LandingNote): the run,
 *  its task, the branch on origin that holds the commit, and the commit, the run's reviewed head. `ci: "running"`: CI has
 *  not answered on that commit yet, so no holder stacks it: one red change costs its whole batch a second run and probes. */
export type LandingNote = { v: 1; run: string; task?: string; branch: string; sha: string; ci?: "running" };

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

/** Who wrote and who committed `rev`, and when, as the environment that makes git write a commit with the same: a
 *  commit made again from the same tree, parents and message with it is the same sha, on any machine, at any time. */
export function identityOf(exec: Exec, at: string, rev: string): Record<string, string> | null {
  const who = exec("git", ["log", "-1", "--date=raw", "--format=%an%x00%ae%x00%ad%x00%cn%x00%ce%x00%cd", rev], at).stdout.replace(/\n$/, "").split("\0");
  if (who.length !== 6) return null;
  const [an, ae, ad, cn, ce, cd] = who;
  return { GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_AUTHOR_DATE: ad, GIT_COMMITTER_NAME: cn, GIT_COMMITTER_EMAIL: ce, GIT_COMMITTER_DATE: cd };
}

/** `rev`'s message in a file under `scratch`, with `runId`'s trailer added when `runId` is given. */
function messageFile(exec: Exec, at: string, rev: string, scratch: string, runId?: string): { file: string } | { failed: string } {
  const file = path.join(scratch, "message");
  const msg = exec("git", ["log", "-1", "--format=%B", rev], at);
  if (msg.status !== 0) return { failed: tail(msg.stderr) };
  // Exactly one newline ends it, whatever the commit had: with none a trailer would join the last line, and with git
  // log's own on top of the message's a commit carried twice would grow a line each time.
  fs.writeFileSync(file, `${msg.stdout.replace(/\n+$/, "")}\n`);
  if (!runId) return { file };
  const added = exec("git", ["interpret-trailers", "--in-place", "--if-exists", "addIfDifferent", "--trailer", `${RUN_TRAILER}: ${runId}`, file], at);
  return added.status === 0 ? { file } : { failed: tail(added.stderr) };
}

/** The tree's HEAD with `runId`'s trailer on its message: amended when it lacks one (its tree, parents and author kept),
 *  as it is when it has it (a rebase keeps the message, so a later round finds it already there). The amend keeps the
 *  commit's committer and date too, and runs no hook, so the same commit marked again (a retry, another machine) is
 *  the same sha: a CI pass of it still counts. */
export function withRunTrailer(exec: Exec, at: string, runId: string): { sha: string } | { failed: string } {
  const git = (...a: string[]) => exec("git", a, at);
  if (runsOf(exec, at, "HEAD").includes(runId)) return { sha: git("rev-parse", "HEAD").stdout.trim() };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "land-trailer-"));
  try {
    const msg = messageFile(exec, at, "HEAD", scratch, runId);
    if ("failed" in msg) return msg;
    const who = identityOf(exec, at, "HEAD");
    if (!who) return { failed: `the committer of ${short(git("rev-parse", "HEAD").stdout.trim())} could not be read` };
    const amended = exec("git", ["-c", "core.hooksPath=/dev/null", "commit", "-q", "--amend", "--no-verify", "--allow-empty", "--cleanup=verbatim", "-F", msg.file], at,
      { GIT_COMMITTER_NAME: who.GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL: who.GIT_COMMITTER_EMAIL, GIT_COMMITTER_DATE: who.GIT_COMMITTER_DATE });
    if (amended.status !== 0) return { failed: tail(amended.stderr || amended.stdout) };
    return { sha: git("rev-parse", "HEAD").stdout.trim() };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** `own` commits carried onto `top` one by one in order, each by git's three-way merge with its own message, author and
 *  committer, the last with `runId`'s trailer when given: the same commits on the same top are the same shas, on any
 *  machine at any time, so what CI said of them still counts. `emptied`: one of them adds nothing there. Writes commits
 *  only. */
export function carryCommits(exec: Exec, at: string, top: string, own: string[], runId?: string): { tip: string; emptied: boolean } | { conflicts: string[] } | { failed: string } {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "land-carry-"));
  const treeOf = (rev: string) => exec("git", ["rev-parse", `${rev}^{tree}`], at).stdout.trim();
  let tip = top, tree = treeOf(top), emptied = false;
  try {
    for (const [i, c] of own.entries()) {
      const merged = mergeTree(exec, at, tip, c, { mergeBase: `${c}^` });
      if (!merged) return { failed: `git could not merge ${short(c)}` };
      if (merged.conflicts.length) return { conflicts: merged.conflicts };
      const msg = messageFile(exec, at, c, scratch, i === own.length - 1 ? runId : undefined);
      if ("failed" in msg) return msg;
      const ident = identityOf(exec, at, c);
      if (!ident) return { failed: `${short(c)}'s author could not be read` };
      const made = exec("git", ["commit-tree", merged.tree, "-p", tip, "-F", msg.file], at, ident);
      if (made.status !== 0) return { failed: tail(made.stderr) };
      emptied ||= merged.tree === tree;
      tree = merged.tree;
      tip = made.stdout.trim();
    }
    return { tip, emptied };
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

/** Whether `rev` carries the waiting landing `run` already (its trailer is there past where `sha` left it): its own station
 *  leaves the line only at its next look, and stacked again it would be a second, empty commit that no CI run judged. */
export function carries(exec: Exec, at: string, rev: string, sha: string, run: string): boolean {
  const since = exec("git", ["merge-base", sha, rev], at).stdout.trim();
  return !!since && landedByRun(exec, at, rev, since, run) !== null;
}

/** The holder says on origin which commit its turn lands, or with null that the turn is over. */
export function nameTop(exec: Exec, at: string, runId: string, top: string | null, log: (line: string) => void): void {
  const r = exec("git", [...GIT_PUSH, "-q", "--no-verify", "--force", "origin", `${top ?? ""}:refs/heads/${topBranch(runId)}`], at);
  if (r.status !== 0 && top) log(`could not name ${short(top)} on ${topBranch(runId)} for the landings behind to be tested on (${tail(r.stderr)})`);
}

/** CI's answer on a waiting change. `rest`: a run that goes on after it, whose answer is a red of the change's own, or null. */
export type OwnCi = CheckCi & { rest?: Promise<CheckCi | null> };

/**
 * A Land's watch over origin while it waits in line, `whileWaiting` handed to holdRepoLease: the first time it is told
 * to wait it pushes `head` to land/<runId> and gives the line the note; then, at most every `checkMs`, it looks for its
 * landing and a red marker (`check`), and leaves the line when it finds one (`outcome` says which). `cleanup` takes
 * land/<runId> off origin once the run no longer waits: it landed, failed, or gave up its place.
 *
 * `ownCi` is CI on the change, on top of the landings ahead of it and by itself (trainCi.ts), started with the wait and run beside it, so that a change joins the line as soon as
 * its review is done rather than after a CI run of its own (2026-12-30: 7 minutes before every landing). While it runs
 * the note says so (`testing`), red it ends the wait with its brief, keeping the place, and with any other answer the
 * change can be stacked. A Land that gets the lease at once never asks for it: the landing's own run judges it.
 */
export function waitingLanding(o: { exec: Exec; cwd: string; runId: string; into: string; head: string; task?: string; log: (line: string) => void; checkMs?: number; now?: () => number; ownCi?: (stopped: AbortSignal) => Promise<OwnCi>;
  /** Told at most every `checkMs` while it waits with CI's answer on it (trainCi.ts nextBatchCi). */
  answered?: () => unknown }) {
  const git = (...a: string[]) => o.exec("git", a, o.cwd);
  const now = o.now ?? Date.now;
  const branch = landBranch(o.runId), red = redBranch(o.runId);
  const target = `origin/${o.into}`;
  // Where the change's commits start: a holder lands them above it, so the trailer is looked for only past it.
  const since = git("merge-base", o.head, target).stdout.trim();
  const count = Number(git("rev-list", "--count", `${since}..${o.head}`).stdout.trim()) || 1;
  let noted = false, onOrigin = false, waited = false, searched = "", lastLook = -Infinity, lastAnswered = -Infinity, told = "";
  let outcome: LineOutcome | null = null;
  const stopOwn = new AbortController();
  let own: "none" | "running" | "done" = "none", noteCi = false, ownRun: Promise<void> = Promise.resolve(), restRun: Promise<void> = Promise.resolve();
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
    git(...GIT_PUSH, "-q", "--no-verify", "origin", "--delete", red);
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
      // The holder that left the marker put its brief on the task as a blocker already (landSplit.ts).
      if (brief) return (outcome = { red: brief });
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

  const testOwn = () => {
    if (!o.ownCi || own !== "none") return;
    own = "running";
    ownRun = o.ownCi(stopOwn.signal).catch((err): OwnCi => ({ verdict: "none", line: `CI could not be asked about ${short(o.head)} (${err instanceof Error ? err.message : String(err)})` })).then((r) => {
      own = "done";
      restRun = (r.rest ?? Promise.resolve(null)).then((late) => { if (late && !stopOwn.signal.aborted) outcome ??= { red: late.line }; }, () => {});
      if (stopOwn.signal.aborted) return;
      o.log(r.verdict === "red" ? `CI went red on ${short(o.head)} while it waited in line` : r.line);
      if (r.verdict === "red") outcome ??= { red: r.line };
    });
  };

  const whileWaiting = async (): Promise<{ note: string } | { leave: string; keep?: boolean } | void> => {
    waited = true;
    const found = check();
    // Red: its session fixes it and the run comes back, to the place it stood in.
    if (found) return "landed" in found ? { leave: `${short(o.head)} landed as ${short(found.landed)}` } : { leave: `CI went red on ${short(o.head)}`, keep: true };
    testOwn();
    if (noted && !noteCi && own === "done" && onOrigin && now() - lastAnswered >= (o.checkMs ?? LINE_CHECK_MS)) { lastAnswered = now(); void o.answered?.(); }
    if (noted && noteCi === (own === "running")) return;
    if (noted && !onOrigin) return;
    noteCi = own === "running";
    const note: LandingNote = { v: 1, run: o.runId, ...(o.task ? { task: o.task } : {}), branch, sha: o.head, ...(noteCi ? { ci: "running" as const } : {}) };
    if (noted) return { note: JSON.stringify(note) };
    noted = true;
    const push = git(...GIT_PUSH, "-q", "--no-verify", "--force", "origin", `${o.head}:refs/heads/${branch}`);
    if (push.status !== 0) { o.log(`could not push ${short(o.head)} to ${branch} for the landing ahead to take (${tail(push.stderr)}); it waits to land alone`); return; }
    onOrigin = true;
    return { note: JSON.stringify(note) };
  };

  return {
    check,
    whileWaiting,
    /** Whether the run was ever told to wait: only then can a holder have landed it before it got the lease. */
    waited: () => waited,
    outcome: () => outcome,
    /** Whether CI on the head by itself still runs. */
    testing: () => own === "running",
    /** Stops waiting for it, and answers once its branch is off origin (or after a few seconds, when the server hangs). */
    stopTesting: async () => { stopOwn.abort(); await within(5_000, ownRun.then(() => restRun)).catch(() => {}); },
    cleanup: () => {
      stopOwn.abort();
      if (!onOrigin) return;
      onOrigin = false;
      git(...GIT_PUSH, "-q", "--no-verify", "origin", "--delete", branch);
    },
  };
}

// ── The holder's half (step 2): the landings waiting behind it go with it ───────────────────────────────────────────

/** How many landings one batch carries, the holder's own included. A turn costs about the same whatever it carries: one
 *  CI run, and one deploy. At 8 the line grew from 48 to 97 on 2026-12-29, with changes 5 hours in it (Ashot: "we need to
 *  parallelize it batch so this kind of thing can't happen"). A red batch is split in rounds (landingCi.ts splitPoints),
 *  so a long one asks the pool for no more runs at once than a short one. */
export const BATCH_MAX = 24;
/** How a landing's holder text starts on the repository's lease (mergeStation.ts), so the line's landings read apart
 *  from a pull request's merge or a checkout's deploy, which keep their own turn. */
export const LANDING_HOLDER = "the landing of ";

/** A landing waiting in line, as its note names it. */
export type Mate = LandingNote & { holder: string };
/** A mate carried onto the batch: `commit` is its last commit there, carrying its run's trailer, with its `count`
 *  commits directly below it, each one of its own in order, so its run finds where it starts (`landed~count`). */
export type StackedMate = { mate: Mate; commit: string; count: number };

const NOTE_SHA = /^[0-9a-f]{40}$/;
const localRef = (runId: string) => `refs/codecast/${landBranch(runId)}`;

/**
 * The landings to stack behind the holder's own: those waiting directly behind it (`/cli/repo-lease/history`, the
 * line `cast repo leases` shows), in line order, up to BATCH_MAX - 1, and only with the repository's landing gate on,
 * since CI on the batch's top is what judges each of them on the combined tree. The batch stops at the first place
 * that is not a landing with a valid note: a pull request's merge or a deploy keeps its turn between landings, and a
 * landing from a cast with no note lands in its own. A landing whose land/<runId> on origin is no longer the commit its
 * note names (it moved on, or left) is passed over and keeps its place. Each mate's commit is fetched to
 * refs/codecast/land/<runId> for stackMates. So is a run in `refused`, which the last question before the push held back. None when the line cannot be read: the holder lands alone. Called only
 * with the gate on, as the station read it once for the round (landSplit.ts judgeLanding).
 */
export async function batchMates(o: { post: (path: string, body: Record<string, unknown>) => Promise<any>; repository: string; exec: Exec; at: string; onto: string; runId: string; refused?: ReadonlySet<string>; log: (line: string) => void }): Promise<Mate[]> {
  const git = (...a: string[]) => o.exec("git", a, o.at);
  let places: Array<{ holder: string; note?: string }>;
  try {
    places = (await o.post("/cli/repo-lease/history", { repository: o.repository, limit: 1 }))?.waiting ?? [];
  } catch (err) {
    o.log(`the landing line could not be read, so this landing goes alone: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
  const refs = new Map(lines(git("ls-remote", "origin", "refs/heads/land-red/*", "refs/heads/land/*").stdout).map((l) => { const [sha, ref] = l.split(/\s+/); return [ref, sha] as const; }));
  const named: Array<LandingNote & { holder: string }> = [];
  for (const place of places) {
    if (named.length >= BATCH_MAX - 1 || !place.holder?.startsWith(LANDING_HOLDER)) break;
    let note: LandingNote | null = null;
    try { note = place.note ? JSON.parse(place.note) : null; } catch { note = null; }
    if (note?.v !== 1 || !note.run || note.run === o.runId || !note.branch || note.branch !== landBranch(note.run) || !NOTE_SHA.test(note.sha ?? "")) break;
    if (o.refused?.has(note.run)) continue;
    const who = note.task ?? `run ${note.run}`;
    if (note.ci === "running") { o.log(`${who} stays out of the batch and keeps its place in line: CI has not answered on it yet`); continue; }
    // A landing a batch ahead already found red (landSplit.ts) has its brief waiting and is about to leave the line.
    if (refs.has(`refs/heads/${redBranch(note.run)}`)) { o.log(`${who} has CI's red verdict waiting for it, so it stays out of the batch`); continue; }
    const at = refs.get(`refs/heads/${note.branch}`);
    if (at !== note.sha) {
      o.log(`${who} waits in line, but origin's ${note.branch} is ${at ? `at ${short(at)}, not` : "not"} the ${short(note.sha)} its note names; it keeps its place`);
      continue;
    }
    named.push({ ...note, holder: place.holder });
  }
  if (!named.length) return [];
  // One fetch for all of them. A branch gone since the look above fails it whole, and then each is fetched alone.
  const spec = (n: LandingNote) => `+refs/heads/${n.branch}:${localRef(n.run)}`;
  const fetch = (...specs: string[]) => git("fetch", "-q", "--no-write-fetch-head", "origin", ...specs).status === 0;
  // A landing of this machine is here already, and fetching it can take minutes (notHeld).
  const missing = new Set(notHeld(o.exec, o.at, named.map((n) => n.sha))), away = named.filter((n) => missing.has(n.sha));
  for (const n of named) if (!missing.has(n.sha)) git("update-ref", localRef(n.run), n.sha);
  const all = !away.length || fetch(...away.map(spec));
  indexPacks(o.exec, o.at, o.log);
  return named.filter((n) => {
    if ((all || fetch(spec(n))) && git("rev-parse", "-q", "--verify", localRef(n.run)).stdout.trim() === n.sha && git("merge-base", "--is-ancestor", n.sha, o.onto).status !== 0 && !carries(o.exec, o.at, o.onto, n.sha, n.run)) return true;
    git("update-ref", "-d", localRef(n.run));
    return false;
  });
}

/** Whether a landing CI has answered on waits behind this one (`cast repo leases`): it can land while this one's CI runs.
 *  A line that cannot be read says no. */
export async function testedWaits(post: (path: string, body: Record<string, unknown>) => Promise<any>, repository: string): Promise<boolean> {
  try {
    const places: Array<{ holder?: string; note?: string }> = (await post("/cli/repo-lease/history", { repository, limit: 1 }))?.waiting ?? [];
    return places.some((p) => p.holder?.startsWith(LANDING_HOLDER) && p.note && JSON.parse(p.note).ci !== "running");
  } catch { return false; }
}

/** How many packs git may have to open one by one before they are worth an index over all of them. */
const PACKS_UNINDEXED = 100;

/**
 * One index over every pack of the checkout, when many are not in it yet. Git's own clean-up is off on a machine that
 * keeps its records, so each fetch leaves a pack: with 12,922 of them (2026-12-30) every git command took 0.3 s and
 * stacking 23 mates 10 of a turn's minutes. The index took 4 s and made git six times faster. It is only added: no pack
 * or object goes.
 */
export function indexPacks(exec: Exec, at: string, log: (line: string) => void, least = PACKS_UNINDEXED): void {
  try {
    const dir = exec("git", ["rev-parse", "--path-format=absolute", "--git-path", "objects/pack"], at).stdout.trim();
    const since = fs.statSync(path.join(dir, "multi-pack-index"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    const packs = fs.readdirSync(dir).filter((f) => f.endsWith(".pack") && (fs.statSync(path.join(dir, f), { throwIfNoEntry: false })?.mtimeMs ?? 0) > since).length;
    if (packs < least) return;
    const r = exec("git", ["multi-pack-index", "write"], at);
    log(r.status === 0 ? `indexed ${packs} git packs together` : `${packs} git packs could not be indexed together, so git stays slow here: ${tail(r.stderr)}`);
  } catch (err) {
    log(`the git packs could not be counted: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Takes away the refs batchMates fetched `mates` to. */
export const forgetMates = (exec: Exec, at: string, mates: Mate[]) => { for (const mate of mates) exec("git", ["update-ref", "-d", localRef(mate.run)], at); };

/** Whether `head`, where a stacked mate's run now waits, is the change the batch carries: a run that asked for its place
 *  again meanwhile rebased onto the main of then. Neither adds anything to the other. A batch of 24 would else be made
 *  again, CI and all, most times one of its runs asks. */
function sameChange(exec: Exec, at: string, b: StackedMate, head: string): boolean {
  const git = (...a: string[]) => exec("git", a, at);
  if (notHeld(exec, at, [head]).length && git("fetch", "-q", "--no-write-fetch-head", "origin", head).status !== 0) return false;
  const below = `${b.commit}~${b.count}`, base = git("merge-base", head, below).stdout.trim();
  const adds = (onto: string, change: string, mergeBase: string) => {
    const merged = mergeTree(exec, at, onto, change, { mergeBase });
    return !merged || merged.conflicts.length > 0 || merged.tree !== git("rev-parse", `${onto}^{tree}`).stdout.trim();
  };
  return !!base && !adds(b.commit, head, base) && !adds(head, b.commit, below);
}

/** The stacked mates whose run stopped waiting for what the batch carries, read just before its push: their land/<runId>
 *  is gone from origin, or holds another change than the one stacked. Such a mate must not land under a run that no
 *  longer waits for it. All of them when origin cannot be read, since none can be vouched for. */
export function withdrawnMates(exec: Exec, at: string, stacked: StackedMate[]): StackedMate[] {
  if (!stacked.length) return [];
  const r = exec("git", ["ls-remote", "origin", ...stacked.map((b) => `refs/heads/${b.mate.branch}`)], at);
  if (r.status !== 0) return stacked;
  const tips = new Map(lines(r.stdout).map((l) => { const [sha, ref] = l.split(/\s+/); return [ref, sha] as const; }));
  return stacked.filter((b) => {
    const tip = tips.get(`refs/heads/${b.mate.branch}`);
    return tip !== b.mate.sha && !(tip && sameChange(exec, at, b, tip));
  });
}

/** How long a batch may take to build before no mate is added and a quick test's red ends it. Each red mate costs a search and another
 *  stacking of all the mates after it: on 2026-12-30 a busy machine held the line 14 minutes before it asked CI. */
const BUILD_MS = 2 * 60_000;
const overBuilt = (rest: number, stacked: number) => `the batch took over ${BUILD_MS / 60_000} min to build, so its first ${stacked + 1} go to CI and the ${rest} after them keep their places`;

/**
 * `mates` stacked in line order onto `top`, the holder's own marked tip: each mate's own commits (from where it left
 * `onto` to its note's sha), carried in order (carryCommits), its last one with the mate's Codecast-Run trailer. Nothing comes between a mate's commits and none is squashed or dropped, even one that adds
 * nothing to the stack, so the mate's run finds its start `count` commits below its trailer. A mate with a merge
 * among its commits, one that conflicts with what is already stacked, one that would set back what the stack
 * holds (undoneChanges), or one the stack fails a `quick` test with (quickTests.ts) is left out and keeps its place in
 * line. The quick tests run once on the whole stack; when it fails one, halving the stack finds the mate it starts to
 * fail with (`own` when it is `top` alone, whose run gets the red), and the rest is stacked again without it. Run after each mate, they took 6
 * of a turn's 19 minutes with 6 landings (2026-12-30, 06:55 UTC). Past BUILD_MS no mate is added and a red
 * ends the building: the mates stacked so far go to CI, and the others keep their places. `ready`: `mates` as an earlier call stacked them on the same top. Writes commits only: the tree's checkout is as it was.
 */
export async function stackMates(o: { exec: Exec; at: string; onto: string; top: string; mates: Mate[]; log: (line: string) => void; undone: (base: string, landing: string, head: string) => string[]; quick?: QuickJudge | null; now?: () => number; keepRefs?: boolean; ready?: StackedMate[] }): Promise<{ top: string; stacked: StackedMate[]; own?: QuickRed }> {
  const git = (...a: string[]) => o.exec("git", a, o.at);
  const skipped = (mate: Mate, why: string) => o.log(`${mate.task ?? `run ${mate.run}`} stays out of the batch and keeps its place in line: ${why}`);
  const now = o.now ?? Date.now, began = now();
  let stacked: StackedMate[] = [...(o.ready ?? [])], ownPasses = false;
  const topOf = () => stacked.at(-1)?.commit ?? o.top;
  const carry = async (mates: Mate[]) => {
    for (const [i, mate] of mates.entries()) {
      if (stacked.length && now() - began > BUILD_MS) { o.log(overBuilt(mates.length - i, stacked.length)); return; }
      // Git runs on this thread: between mates the lease's renewal gets its turn.
      await new Promise((r) => setImmediate(r));
      const skip = (why: string) => skipped(mate, why), top = topOf();
      const since = git("merge-base", mate.sha, o.onto).stdout.trim();
      const own = lines(git("rev-list", "--reverse", "--topo-order", `${since}..${mate.sha}`).stdout);
      if (!since || !own.length) { skip(`${short(mate.sha)} has no commits of its own on ${short(o.onto)}`); continue; }
      if (lines(git("rev-list", "--merges", `${since}..${mate.sha}`).stdout).length) { skip("its commits include a merge"); continue; }
      const carried = carryCommits(o.exec, o.at, top, own, mate.run);
      if ("conflicts" in carried) { skip(`it conflicts with the batch ahead of it in ${carried.conflicts.join(", ")}`); continue; }
      if ("failed" in carried) { skip(carried.failed); continue; }
      const at = carried.tip;
      const undone = o.undone(top, at, mate.sha);
      if (undone.length) { skip(`it would set back what the batch holds in ${undone.join(", ")}`); continue; }
      stacked.push({ mate, commit: at, count: own.length });
    }
  };
  try {
    if (!o.ready) await carry(o.mates);
    while (o.quick && stacked.length) {
      let red = await o.quick(topOf());
      if (!red) break;
      // The holder's own change is asked about only now: a stack that passes needs no second run.
      const own = ownPasses ? null : await o.quick(o.top);
      if (own) return { top: o.top, stacked: [], own };
      ownPasses = true;
      // The first `lo` mates pass and the first `hi` fail.
      let lo = 0, hi = stacked.length;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1, r = await o.quick(stacked[mid - 1].commit, red.names);
        if (r) { hi = mid; red = r; } else lo = mid;
      }
      skipped(stacked[lo].mate, `the batch fails a quick test with it: ${red.tests}`);
      const after = stacked.slice(hi).map((b) => b.mate);
      stacked = stacked.slice(0, lo);
      if (lo && after.length && now() - began > BUILD_MS) {
        o.log(overBuilt(after.length, lo));
        break;
      }
      await carry(after);
    }
  } finally {
    if (!o.keepRefs) forgetMates(o.exec, o.at, o.mates);
  }
  return { top: topOf(), stacked };
}

/** A landing by its task and run, as the line, the briefs and the deploy record name it. */
export const runName = (run: string, task?: string) => (task ? `${task} (run ${run})` : `run ${run}`);
const mateNames = (batch: StackedMate[]) => batch.map((b) => runName(b.mate.run, b.mate.task)).join(", ");
/** The holder and the mates stacked on it, in the order they sit. */
export const batchNames = (runId: string, task: string | undefined, stacked: StackedMate[]) => [runName(runId, task), ...stacked.map((b) => runName(b.mate.run, b.mate.task))].join(", ");

/** The holder's batch for a round: its own marked `tip` alone (`stacked` empty), or with those of `mates`
 *  (batchMates) stackMates took, checked out at the `top` for CI and the before-merge steps. `gate` is the answer it was made under,
 *  for landingCi to judge it by; `names` says which runs went together (empty with no batch), for the log, the red
 *  brief and the failure line, since until a red batch is split what fails on it may be another landing's. */
export async function makeBatch(o: { mates: Mate[]; ready?: StackedMate[]; exec: Exec; at: string; into: string; onto: string; tip: string; runId: string; task?: string; log: (line: string) => void; undone: (base: string, landing: string, head: string) => string[]; quick?: QuickJudge | null }): Promise<{ top: string; stacked: StackedMate[]; names: string } | { failed: string } | { own: QuickRed }> {
  const { top, stacked, own } = await stackMates({ ...o, top: o.tip });
  if (own) return { own };
  const names = stacked.length ? batchNames(o.runId, o.task, stacked) : "";
  if (stacked.length) {
    o.log(`landing ${stacked.length + 1} together on ${o.into} at ${short(o.onto)}, CI once on ${short(top)}: ${names}`);
    const out = o.exec("git", ["checkout", "-q", "--detach", top], o.at);
    if (out.status !== 0) return { failed: `could not check out the batch's top ${short(top)} (${tail(out.stderr)}); nothing landed` };
  }
  return { top, stacked, names };
}

/** Why the batch cannot be pushed as stacked, or null: a mate whose run stopped waiting after it was stacked. */
export function batchWithdrawn(exec: Exec, at: string, stacked: StackedMate[]): string | null {
  const gone = withdrawnMates(exec, at, stacked);
  if (!gone.length) return null;
  const many = gone.length > 1;
  return `${mateNames(gone)} stopped waiting after ${many ? "they were" : "it was"} stacked; the batch is made again without ${many ? "them" : "it"}`;
}

/** One landing a batch carried, as a ship pass lists its commits: the run and task go in the message. */
export type ShipPassCommit = { sha: string; message: string; files: number };
/** A batch's landings and the sha it pushed, for its one ship pass (mergeStation.ts recordDeploys). */
export type ShipPassBatch = { commits: ShipPassCommit[]; pushed: string };

/** The ship pass of a batch that landed: the holder's own commit (`tip`, on `onto`) and each mate's last commit, each
 *  with its subject, run and task and how many files it changed; undefined when nothing went with the holder. */
export function batchPass(exec: Exec, at: string, own: { tip: string; onto: string; runId: string; task?: string }, carried: StackedMate[], pushed: string): ShipPassBatch | undefined {
  if (!carried.length) return undefined;
  const git = (...a: string[]) => exec("git", a, at).stdout;
  const landings = [{ sha: own.tip, run: own.runId, task: own.task, from: own.onto }, ...carried.map((b) => ({ sha: b.commit, run: b.mate.run, task: b.mate.task, from: `${b.commit}~${b.count}` }))];
  const commits = landings.map((c) => ({ sha: c.sha, message: `${git("log", "-1", "--format=%s", c.sha).trim()} (${runName(c.run, c.task)})`, files: lines(git("diff", "--name-only", "--no-renames", c.from, c.sha)).length }));
  return { commits, pushed };
}
