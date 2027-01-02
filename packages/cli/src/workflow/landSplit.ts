// A red batch split (ct-112403, step 3 of 4; design https://codecast.sh/a/E5J8l4xfbdaG §3 step 5), ported from Union's
// landBatch red handling (union-mobile line.ts: the probes, redMarker, batchRedVerdict).
//
// CI failed on a batch's top (landBatch.ts), and beside its second run landingCi.ts ran CI on every shorter stack: the
// holder's own tip, then the holder with its first mate, and so on. A landing is blamed on two red runs that hold it:
// the top's, and that of the shortest red stack, on a test they share. A top with no second verdict in time blames
// nobody by itself, and the green stacks still land. Main takes the longest stack proven green, and the
// first red one above it is blamed on the landing it added: the holder exits 7 with the brief, a mate gets the brief as a marker
// commit on land-red/<run> (its waiting station reads it, landBatch.ts waitingLanding, and exits 7), with a blocker on
// its task. A stack CI passed lands whatever a shorter one said, and the blame starts above it. Landings after it get nothing and keep their places. A stack with no verdict, or red only where main is red
// too, blames nobody: the green stacks below it still land. With none, a stack with no verdict holds as when the pool
// does not answer (exit 4, poolHold), and one red only where main is exits 2.
import { GIT_PUSH } from "../gitPush.js";
import * as fs from "node:fs";
import os from "node:os";
import * as path from "node:path";
import { contentsHeld, undoneChanges, type Exec } from "../lineMerge.js";
import { failingJobs, failureLabels, greenLength, landingCi, landingRequest, ownPass, passed, readGate, redBrief, shareFailure, type Gate, type LandingCiArgs, type Probe, type Show, type Split } from "./landingCi";
import { batchMates, batchNames, forgetMates, makeBatch, nameTop, redBranch, runName, stackMates, type Mate, type StackedMate } from "./landBatch";
import { noteCommand } from "./runNoteCmd";
import { quickJudge, type QuickRed, type QuickStep } from "./quickTests";

type Kept = { top: string; stacked: StackedMate[]; names: string };
type Post = (path: string, body: Record<string, unknown>) => Promise<any>;

/** What the Rebase station (templates/line/rebase.sh) leaves in the run's directory when it skipped the project check
 *  because the landing gate was on: the repository whose gate it read. A passing check there takes it away. */
export const UNCHECKED_FILE = "rebase-unchecked";

/** A direct landing's gate for the round, read once (a pull request's merge reads none). A change the Rebase station
 *  left unchecked under a gate that is now off goes back to be checked (exit 3); when Land cannot read the gate the
 *  Rebase station read (no repository here, or another one), it is refused (exit 2) rather than sent round again. */
export async function landingRound(o: { pr: number | null; post: Post; repository: string | null | undefined; runDir: string }): Promise<{ gate: Gate | null } | { code: 2 | 3; line: string }> {
  if (o.pr !== null) return { gate: null };
  const read = o.repository ? await readGate(o.post, o.repository) : null;
  if (read && "refused" in read) return { code: 2, line: read.refused };
  let marked: string | null = null;
  try { marked = fs.readFileSync(path.join(o.runDir, UNCHECKED_FILE), "utf-8").trim(); } catch { marked = null; }
  if (marked === null || read?.on) return { gate: read };
  if (!marked) return { code: 2, line: "nothing has judged this change: the landing gate is off, so CI does not, and no machine could run the project's check; nothing landed" };
  if (!o.repository || marked !== o.repository) return { code: 2, line: `the Rebase station left this change unchecked under ${marked ? `${marked}'s` : "a"} landing gate, but Land reads ${o.repository ? `${o.repository}'s gate` : "no repository here"}, so nothing judges it; nothing landed` };
  return { code: 3, line: `the Rebase station did not check this change because ${marked}'s landing gate was on, and the gate is off now; the change goes back to be checked` };
}

/** Whether the landing gate came on during a round that read it off: the round goes again, for CI to judge. */
export async function gateCameOn(o: { post: Post; repository: string | null | undefined; into: string; log: (line: string) => void }): Promise<boolean> {
  const read = o.repository ? await readGate(o.post, o.repository) : null;
  if (!read || "refused" in read || !read.on) return false;
  o.log(`${o.repository}'s landing gate came on during this round; onto ${o.into} again, for CI to judge`);
  return true;
}

/** How many turns at the lease in a row the CI pool may end with no verdict on a run before it fails (exit 2): each
 *  one before gives the lease to the next in line and keeps the run's place (exit 4). */
export const POOL_HOLDS = 3;
/** The run's turns in a row that ended with no verdict from the pool, in its directory; any verdict takes it away. */
const HOLDS_FILE = "landing-pool-holds";

/** A turn that ended with no verdict from the pool (exit 4): the lease's release keeps the run a place in line
 *  (`requeue`), and the graph runs Land again, rather than failing the run back through its checks to the back of the
 *  line for a broken host. The POOL_HOLDS-th in a row fails as before, naming the pool. */
function poolHold(o: { runDir: string; requeue: () => void }, line: string): { code: 2 | 4; line: string } {
  const file = path.join(o.runDir, HOLDS_FILE);
  let held = 0;
  try { held = Number(fs.readFileSync(file, "utf-8").trim()) || 0; } catch { held = 0; }
  if (++held >= POOL_HOLDS) {
    fs.rmSync(file, { force: true });
    return { code: 2, line: `${line}; the CI pool gave no verdict on ${held} turns in a row at the lease, so this run stops asking it` };
  }
  fs.writeFileSync(file, String(held));
  o.requeue();
  return { code: 4, line: `${line}; the lease goes to the next landing and this run keeps its place in line (${held} of ${POOL_HOLDS} turns with no verdict)` };
}

/** A direct landing's turn at CI: with the `gate` on (read once a round by the station), its own tip through the
 *  repository's quick tests (quickTests.ts), then the batch made behind it (landBatch.ts makeBatch) when `batching` and
 *  CI has nothing on that tip yet (ownVerdict), judged by landingCi.ts, split when it is red (blameBatch). What lands, or the station's exit and line; a turn
 *  the pool gave no verdict on goes through poolHold. */
export async function judgeLanding(o: {
  batching: boolean; gate: Gate | null; post: (path: string, body: Record<string, unknown>) => Promise<any>; repository: string | null | undefined;
  exec: Exec; at: string; into: string; onto: string; tip: string; unmarked?: string; runId: string; task?: string;
  /** Runs the last question before the push held back this turn: they stay out of the batch. */
  refused?: ReadonlySet<string>;
  log: (line: string) => void; ci?: Pick<LandingCiArgs, "sleep" | "now" | "budgetMs">; runDir: string; requeue: () => void;
  step: QuickStep;
}): Promise<{ code: 2 | 4 | 7; line: string } | Kept> {
  const judged = await judgeOnce(o);
  if ("code" in judged && judged.code === 4) return poolHold(o, judged.line);
  fs.rmSync(path.join(o.runDir, HOLDS_FILE), { force: true });
  return judged;
}

async function judgeOnce(o: Parameters<typeof judgeLanding>[0]): Promise<{ code: 2 | 4 | 7; line: string } | Kept> {
  const held = contentsHeld(o.exec, o.at);
  const undone = (base: string, landing: string, head: string) => undoneChanges(o.exec, o.at, base, landing, { head, held }).map((u) => u.file);
  const quick = o.gate?.on && o.repository ? quickJudge(o) : null;
  const ownRed = (own: QuickRed) => redAlone(o, own.brief(`A quick test fails on this change rebased onto main at ${short(o.onto)} (${short(o.tip)}), so nothing landed and CI was not asked. The landings behind it keep their places.`));
  const single = { top: o.tip, stacked: [], names: "" };
  const batch = o.batching && o.gate?.on && o.repository ? { ...o, repository: o.repository, undone, quick } : null;
  const mates = batch ? await batchMates(batch) : [];
  const proven = batch ? await provenStack({ ...batch, mates, runner: o.gate!.name }) : null;
  const names = (top: string) => { if (batch) nameTop(o.exec, o.at, o.runId, top, o.log); };
  if (proven && proven.names !== undefined) { forgetMates(o.exec, o.at, mates); names(proven.top); return proven; }
  const running = !!proven && "running" in proven, ready = proven && "stacked" in proven ? proven.stacked : undefined;
  const alone = running || !mates.length || (mates.length < WORTH_A_RUN && await ownPass({ ...batch!, runner: o.gate!.name }));
  if (alone) forgetMates(o.exec, o.at, mates);
  const made = alone ? single : await makeBatch({ ...batch!, mates, ready });
  if ("own" in made) return ownRed(made.own);
  if ("failed" in made) return { code: 2, line: made.failed };
  // With nothing stacked the quick tests have not seen the change yet.
  const own = made.stacked.length || running ? null : await quick?.(o.tip);
  if (own) return ownRed(own);
  names(made.top);
  const prefixes = made.stacked.length ? [o.tip, ...made.stacked.slice(0, -1).map((b) => b.commit)] : undefined;
  const red = await landingCi({ repository: o.repository, runId: o.runId, tip: made.top, ...(o.unmarked ? { unmarked: o.unmarked } : {}), ...(o.gate ? { gate: o.gate } : {}),
    ...(prefixes ? { prefixes } : {}), onto: o.onto, at: o.at, post: o.post, exec: o.exec, log: o.log, taskId: o.task, ...o.ci });
  if (!red) return made;
  if ("code" in red) return red;
  const kept = await blameBatch({ ...o, repository: o.repository!, stacked: made.stacked, split: red.split });
  if ("top" in kept) names(kept.top);
  return kept;
}

/** How many waiting landings make a batch worth its CI run to a holder CI has passed already. With fewer it lands alone
 *  at once; on 2026-12-30 a holder did that with 90 waiting, one change in a turn of 10 minutes. */
const WORTH_A_RUN = 4;

/**
 * The longest stack of the holder and its mates CI has passed already, tested while they waited (trainCi.ts): it lands
 * with no quick test and no CI run. `running`: none is, and CI still runs on the holder's own tip alone, which its turn waits
 * for rather than asking anew; the landings behind it are tested on top of that commit. `stacked` alone: the turn judges that
 * batch itself, as it does with a line long enough to be worth a run where only the holder's own tip passed.
 */
async function provenStack(o: Parameters<typeof judgeLanding>[0] & { repository: string; mates: Mate[]; runner: string | null; undone: (base: string, landing: string, head: string) => string[] }): Promise<Kept | { running: true; names?: undefined } | { stacked: StackedMate[]; names?: undefined }> {
  const { stacked } = o.mates.length ? await stackMates({ ...o, top: o.tip, quick: null, keepRefs: true }) : { stacked: [] };
  const show = (sha: string): Promise<Show> => o.post("/cli/ci/show", { repository: o.repository, sha }).catch(() => ({}));
  const shows = await Promise.all([o.tip, ...stacked.map((b) => b.commit)].map(show));
  let n = shows.map((r) => passed(r, o.runner)).lastIndexOf(true);
  if (n < 0 && o.unmarked && passed(await show(o.unmarked), o.runner)) n = 0;
  // The longest stack CI runs on now, asked for while the turn was another's (trainCi.ts nextBatchCi): joined, where one
  // landing more would be a run from the start.
  const live = shows.map((r) => { const status = landingRequest(r)?.status; return !!status && status !== "completed"; }).lastIndexOf(true);
  const judged = live > 0 ? stacked.slice(0, live) : stacked;
  if (n < 0) return live === 0 ? { running: true } : { stacked: judged };
  if (n === 0 && o.mates.length >= WORTH_A_RUN) return { stacked: judged };
  const carried = stacked.slice(0, n), top = carried.at(-1)?.commit ?? o.tip;
  const names = n ? batchNames(o.runId, o.task, carried) : "";
  if (n && o.exec("git", ["checkout", "-q", "--detach", top], o.at).status !== 0) return { stacked };
  o.log(`CI already passed ${short(top)} while it waited in line, so it lands with no run of its own${n ? `: ${names}` : ""}`);
  return { top, stacked: carried, names };
}

const short = (sha: string) => sha.slice(0, 10);
const tail = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean).slice(-3).join(" | ");

/** Where a stack's verdict can be read: the run's page, else the command that shows it. */
const runOf = (p: Probe) => {
  const run = (p.show.runs ?? []).filter((x) => x.kind === "runner" && x.run_kind === "landing").sort((x, y) => y.started_at - x.started_at)[0];
  return `${run?.url ?? `\`cast ci show ${p.sha}\``} (${short(p.sha)} as ${p.branch})`;
};

/** Every failing test of the red stack fails on main's own run of `onto` too: no landing in the batch made it red. */
export function redOnlyWhereMainIs(red: Show, main: Show): boolean {
  const failing = failureLabels(failingJobs(red));
  const onMain = new Set(failureLabels(failingJobs(main, "main")));
  return failing.length > 0 && failing.every((f) => onMain.has(f));
}

/** A commit with `commit`'s tree whose parent is `commit` and whose message is `brief`: what a waiting Land reads
 *  as CI's verdict on it (landBatch.ts readRed). */
function marker(exec: Exec, at: string, commit: string, brief: string): { sha: string } | { failed: string } {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "land-red-"));
  try {
    const file = path.join(scratch, "message");
    fs.writeFileSync(file, `${brief}\n`);
    const made = exec("git", ["commit-tree", `${commit}^{tree}`, "-p", commit, "-F", file], at);
    return made.status === 0 ? { sha: made.stdout.trim() } : { failed: tail(made.stderr) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The holder's own change is red: the brief is a blocker on it, and its session's next turn (exit 7). */
function redAlone(o: { exec: Exec; at: string; task?: string }, brief: string): { code: 7; line: string } {
  if (o.task) o.exec("cast", noteCommand(o.task, brief, "blocker"), o.at);
  return { code: 7, line: brief };
}

/** What lands of a batch red on its top, given CI on each shorter stack (`probes`, the holder's own tip first):
 *  the longest stack proven green, checked out, with the mates in it; or the holder's exit when none is. */
export async function blameBatch(o: {
  exec: Exec; at: string; post: (path: string, body: Record<string, unknown>) => Promise<any>; repository: string;
  runId: string; task?: string; onto: string; tip: string; stacked: StackedMate[];
  split: Split; log: (line: string) => void;
}): Promise<{ code: 2 | 4 | 7; line: string } | Kept> {
  const { runner, reds } = o.split;
  const failed = `CI (${runner}) failed ${reds > 1 ? "twice " : ""}on`;
  const stack = [o.tip, ...o.stacked.map((b) => b.commit)];
  const verdicts: Probe[] = [...o.split.probes, { sha: stack.at(-1)!, branch: `land/${o.runId}`, state: reds > 1 ? "failed" : "unjudged", show: o.split.top, why: "it is red once, and its second run gave none in time" }];
  // CI passed that exact tree, every landing below it included, so a shorter stack red or unjudged under it holds
  // nothing back: on 2026-12-30 a flaky test on the first 2 kept a green 4 off main (ct-121840's batch).
  const landed = greenLength(verdicts);
  const passedOver = verdicts.slice(0, landed).filter((v) => v.state !== "passed").length;
  if (passedOver) o.log(`CI (${runner}) passed the first ${landed} of the batch together, so ${passedOver} shorter stack${passedOver > 1 ? "s" : ""} it did not pass hold${passedOver > 1 ? "" : "s"} nothing back`);
  const first = verdicts[landed];
  const below = landed ? `the first ${landed} (${batchNames(o.runId, o.task, o.stacked.slice(0, landed - 1))})` : "";
  const keep = (why: string, code: 2 | 4 = 2): { code: 2 | 4; line: string } | Kept => {
    if (!landed) return { code, line: `${why}; no landing is blamed and nothing landed` };
    o.log(`${why}; no landing is blamed, and ${below} land`);
    return land();
  };
  // The steps run from this checkout: one that failed would deploy the red top under the kept stack's name.
  const land = (): { code: 2; line: string } | Kept => {
    const top = stack[landed - 1], stacked = o.stacked.slice(0, landed - 1);
    const out = o.exec("git", ["checkout", "-q", "--detach", top], o.at);
    if (out.status !== 0) return { code: 2, line: `could not check out ${short(top)}, the batch's longest green stack (${tail(out.stderr)}); nothing landed` };
    return { top, stacked, names: stacked.length ? batchNames(o.runId, o.task, stacked) : "" };
  };

  if (first.state === "unjudged") return keep(`CI (${runner}) gave no verdict on the first ${landed + 1} of the batch, ${runOf(first)}: ${first.why}`, 4);
  // With the top red only once the turn ran out before CI could say more: the run keeps its place and asks again.
  const unsure = reds > 1 ? 2 : 4;
  // A stack red on other tests than the top's says nothing about who made the top red: a flaky test, most likely.
  if (!failingJobs(o.split.top).length) return keep(`${failed} the batch's top, but its verdict names no failing job to tell whose red it is`, unsure);
  if (!shareFailure(first.show, o.split.top)) return keep(`CI (${runner}) failed on the first ${landed + 1} of the batch, ${runOf(first)}, on other tests than the batch's top`, unsure);
  const main = await o.post("/cli/ci/show", { repository: o.repository, sha: o.onto }).catch((): Show => ({}));
  if (redOnlyWhereMainIs(first.show, main)) return keep(`CI (${runner}) failed on the first ${landed + 1} of the batch, ${runOf(first)}, only where main at ${short(o.onto)} fails too`);

  const red = `${failed} a batch of ${stack.length} landings stacked onto main at ${short(o.onto)} (${short(stack.at(-1)!)}), then on`;
  if (!landed) {
    const brief = redBrief(first.show, { tip: first.sha, onto: o.onto }, runner, `${red} this change alone, ${runOf(first)}, so nothing landed. The landings behind it keep their places.`);
    return redAlone(o, brief);
  }
  const culprit = o.stacked[landed - 1];
  const brief = redBrief(first.show, { tip: first.sha, onto: o.onto }, runner,
    `${red} this change stacked on ${below}, ${runOf(first)}, while those were green, so they land without it.`);
  const kept = land();
  if ("code" in kept) return kept;
  const made = marker(o.exec, o.at, culprit.commit, brief);
  const pushed = "sha" in made ? o.exec("git", [...GIT_PUSH, "-q", "--no-verify", "--force", "origin", `${made.sha}:refs/heads/${redBranch(culprit.mate.run)}`], o.at) : null;
  if (!pushed || pushed.status !== 0) o.log(`${runName(culprit.mate.run, culprit.mate.task)} made the batch red, but its brief could not be left on ${redBranch(culprit.mate.run)} (${"failed" in made ? made.failed : tail(pushed!.stderr)}); its own turn runs CI on it again`);
  if (culprit.mate.task) o.exec("cast", noteCommand(culprit.mate.task, brief, "blocker"), o.at);
  o.log(`${runName(culprit.mate.run, culprit.mate.task)} is the first red in the batch, ${runOf(first)}; ${below} land, and the landings after it keep their places`);
  return kept;
}
