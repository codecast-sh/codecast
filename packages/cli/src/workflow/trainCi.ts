// CI for a landing that waits in line, on the tree it is expected to land as (ct-122624): what the holder is landing,
// then every landing waiting ahead that it does not carry, then its own commits, stacked as a holder stacks a batch (landBatch.ts stackMates).
// The same commits on the same top are the same shas on any machine (carryCommits), so once those ahead have landed,
// the commit this run rebases to is the one CI judged, and it lands on that pass with no CI run at its turn
// (landSplit.ts provenStack). Tested alone and again in its batch, a change spent 12 to 25 minutes at Land (2026-12-31).
//
// It is a guess: a landing ahead may go red, leave or conflict. Then this one's pass still says it works with others,
// and its turn runs CI on the batch as before.
import { contentsHeld, fetchOrigin, notHeld, undoneChanges, type Exec } from "../lineMerge.js";
import { checkCi, type CheckCi } from "./checkCi";
import { LANDING_HOLDER, carries, landBranch, stackMates, topBranch, type LandingNote, type Mate, type OwnCi } from "./landBatch";
import { passed } from "./landingCi";
import type { Early } from "./earlyCi";

/** How long to wait for the holder to say what it lands (its rebase and quick tests come first), and how often to look. */
export const HOLDER_TOP_MS = 3 * 60_000;
const LOOK_MS = 10_000;

/** `tip`: the commit to test. `below`: what it sits on, the default branch's tip at its turn if the guess holds.
 *  `alone`: nothing of another landing is in it. */
export type Train = { tip: string; below: string; alone: boolean };

type Place = { holder?: string; note?: string };
const noteOf = (p: Place | null | undefined): LandingNote | null => {
  try {
    const n = p?.note ? JSON.parse(p.note) : null;
    return n?.v === 1 && n.run && n.branch === landBranch(n.run) && /^[0-9a-f]{40}$/.test(n.sha ?? "") ? n : null;
  } catch { return null; }
};

/** The run's early commit in place of `tip`, when it is the same commits on the same `onto` and only their commit times
 *  differ: the change flow's own rebase writes them anew. CI then answers on the run it has, finished or not; asked about
 *  the new sha it began again (chg-192, 2027-01-01: 7 minutes more, with a run of the same tree 4 minutes in). */
export function asAsked(o: { exec: Exec; at: string; early?: Early | null; onto: string; tip: string }): string {
  if (!o.early || o.early.tip === o.tip || o.early.below !== o.onto) return o.tip;
  const read = (tip: string) => o.exec("git", ["log", "--reverse", "--format=%T%n%an%n%ae%n%at%n%B%x00", `${o.onto}..${tip}`], o.at);
  const mine = read(o.tip), asked = read(o.early.tip);
  return mine.status === 0 && asked.status === 0 && mine.stdout.trim() && mine.stdout === asked.stdout ? o.early.tip : o.tip;
}

/** The tree to test `head` as, or null when it cannot be told: `head` is then tested as it stands. `byItself` leaves the
 *  landings ahead out: the change on the default branch as it is now, the commit it lands as when none of them does. */
export async function trainFor(o: {
  post: (path: string, body: Record<string, unknown>) => Promise<any>; repository: string; exec: Exec; at: string; into: string;
  runId: string; head: string; byItself?: boolean; sleep: (ms: number) => Promise<unknown>; now?: () => number; log: (line: string) => void;
}): Promise<Train | null> {
  const git = (...a: string[]) => o.exec("git", a, o.at);
  const now = o.now ?? Date.now, until = now() + HOLDER_TOP_MS;
  const tipOf = (branch: string) => git("ls-remote", "origin", `refs/heads/${branch}`).stdout.split(/\s/)[0] ?? "";
  /** What is ahead now: the commit the default branch will be at, and the landings between it and this one. Undefined
   *  while one of them has not said yet. */
  const ahead = async (): Promise<{ base: string; mates: Mate[] } | null | undefined> => {
    const line = await o.post("/cli/repo-lease/history", { repository: o.repository, limit: 1 });
    const waiting: Place[] = line?.waiting ?? [], mine = waiting.findIndex((p) => p.holder?.includes(`(run ${o.runId})`));
    if (mine < 0) return null;
    const before = waiting.slice(0, mine);
    // A deploy or a pull request's merge between them moves the default branch to a commit nobody can name yet.
    if (before.some((p) => !p.holder?.startsWith(LANDING_HOLDER))) return null;
    const mates = before.map((p) => { const n = noteOf(p); return n && { ...n, holder: p.holder! }; });
    if (mates.some((m) => !m)) return undefined;
    let base = tipOf(o.into);
    if (line.holder?.holder?.startsWith(LANDING_HOLDER)) {
      const holding = noteOf(line.holder), run = holding?.run ?? /\(run ([\w-]+)\)/.exec(line.holder.holder)?.[1];
      // A holder from a cast that does not name its top (nameTop) has it on land/<run> while CI runs, and before that
      // nothing, or still the head it waited with.
      const asked = () => { const at = tipOf(landBranch(run!)); return at === holding?.sha ? "" : at; };
      base = run ? tipOf(topBranch(run)) || asked() : "";
      if (!base) return undefined;
    } else if (line.holder) return null;
    return base ? { base, mates: mates as Mate[] } : null;
  };
  let seen = o.byItself ? { base: tipOf(o.into), mates: [] } : await ahead();
  while (seen === undefined && now() < until) { await o.sleep(LOOK_MS); seen = await ahead(); }
  if (!seen?.base) return null;
  const { base, mates } = seen;
  if (fetchOrigin(o.exec, o.at, [o.into]).status !== 0) return null;
  // By sha, with no ref of their own: a holder on this machine keeps refs of the same landings.
  const missing = notHeld(o.exec, o.at, [base, ...mates.map((m) => m.sha)]);
  if (missing.length && git("fetch", "-q", "--no-write-fetch-head", "origin", ...missing).status !== 0) return null;
  // One that does not hold the default branch is an older turn's, and lands nothing.
  if (git("merge-base", "--is-ancestor", `origin/${o.into}`, base).status !== 0) return null;
  // The holder's batch, and what landed a moment ago, stay in line until their own stations look.
  const behind = mates.filter((m) => !carries(o.exec, o.at, base, m.sha, m.run));
  const me: Mate = { v: 1, run: o.runId, branch: landBranch(o.runId), sha: o.head, holder: "" };
  const held = contentsHeld(o.exec, o.at);
  const { stacked } = await stackMates({ exec: o.exec, at: o.at, onto: base, top: base, mates: [...behind, me], log: () => {}, keepRefs: true,
    undone: (from, landing, of) => undoneChanges(o.exec, o.at, from, landing, { head: of, held }).map((u) => u.file) });
  const last = stacked.at(-1);
  if (last?.mate.run !== o.runId) return null;
  const alone = stacked.length === 1 && base === git("rev-parse", `origin/${o.into}`).stdout.trim();
  return { tip: last.commit, below: stacked.at(-2)?.commit ?? base, alone };
}

const short = (sha: string) => sha.slice(0, 10);

/**
 * CI's word on a change that waits in line, tested on top of the landings ahead of it and, unless CI passed those
 * already, by itself on main beside that. One run after the other cost it both: on 2026-12-31, 27 of 68 changes were red
 * only for a landing ahead of them, 8 minutes each, before the run by themselves that passed.
 *
 * Passed either way it is answered, and a holder may stack it. Passed by itself first, the other run goes on (`rest`): it
 * is the one that lands with no further run if those ahead land. Red on top of landings CI passed, it is the change's own.
 * Red by itself, the other run is waited for: a pass there says the red was a flaky test or is mended ahead of it.
 * `trains` gets each tree as it goes to CI. `early`, the run asked for beside the review (earlyCi.ts), is the run by
 * itself when there is one: it has often answered already, and is used also where CI passed the landings ahead.
 */
export async function judgeInLine(o: Omit<Parameters<typeof trainFor>[0], "byItself"> & {
  onto: string; runner: string | null; stopped: AbortSignal; trains: Train[]; early?: Early | null;
}): Promise<OwnCi> {
  const { repository, runId, at, exec, post, log, head } = o;
  const ends = (signal: AbortSignal) => {
    const ended = new Promise<never>((_, no) => signal.addEventListener("abort", () => no(new Error("the wait in line ended")), { once: true }));
    ended.catch(() => {});
    return (ms: number) => Promise.race([ended, o.sleep(ms)]) as Promise<void>;
  };
  const judge = (sha: string, signal: AbortSignal, onto = o.onto, standing = false) => checkCi({ repository, sha, onto, standing, runId, at, exec, post, log, sleep: ends(signal) });
  const over: CheckCi = { verdict: "none", line: "the wait in line ended" };
  const train = await trainFor({ ...o, sleep: ends(o.stopped) }).catch(() => null);
  if (o.stopped.aborted) return over;
  // With nobody ahead, or where that cannot be told, the run beside the review answers when it is on this very tree.
  const tip = train?.alone ? asAsked({ exec, at, early: o.early, onto: train.below, tip: train.tip }) : train?.tip;
  if (train) o.trains.push({ ...train, tip: tip! });
  if (!train || train.alone) {
    if (o.early && (!train || tip === o.early.tip)) {
      const found = await judge(o.early.tip, o.stopped, o.early.below, true);
      if (found.verdict !== "none" || o.stopped.aborted) return found;
    }
    return await judge(train?.tip ?? head, o.stopped);
  }

  const belowPassed = async () => passed(await post("/cli/ci/show", { repository, sha: train.below }).catch(() => ({})), o.runner);
  const itsOwn = (found: CheckCi): CheckCi => ({ ...found, line: `${found.line}\n\n${short(train.tip)} is this change (${short(head)}) on top of the landings ahead of it in line (${short(train.below)}), which CI passed without it.` });
  // Asked for first: the pool serves runs in the order asked, and this is the one that can land with no other.
  const stacked = judge(train.tip, o.stopped).catch((err): CheckCi => ({ verdict: "none", line: `CI could not be asked about ${short(train.tip)} (${err instanceof Error ? err.message : String(err)})` }));
  if (!o.early && (await belowPassed())) { const found = await stacked; return found.verdict === "red" ? itsOwn(found) : found; }

  const drop = new AbortController(), stop = () => drop.abort();
  o.stopped.addEventListener("abort", stop, { once: true });
  // On main as it is now: where it started, a pass would not cover the commit it lands as, and its turn ran CI again.
  const byItself = (async (): Promise<CheckCi> => {
    if (o.early) {
      o.trains.push({ ...o.early, alone: true });
      const found = await judge(o.early.tip, drop.signal, o.early.below, true);
      if (found.verdict !== "none" || drop.signal.aborted) return found;
    }
    const own = await trainFor({ ...o, byItself: true }).catch(() => null);
    if (drop.signal.aborted) return over;
    if (own) o.trains.push(own);
    return await judge(own?.tip ?? head, drop.signal);
  })().catch((): CheckCi => over);

  const first = await Promise.race([stacked.then((found) => ({ found, on: "stack" as const })), byItself.then((found) => ({ found, on: "main" as const }))]);
  if (first.on === "main" && first.found.verdict === "green") {
    return { ...first.found, rest: stacked.then(async (found) => (found.verdict === "red" && !o.stopped.aborted && (await belowPassed()) ? itsOwn(found) : null)) };
  }
  const found = first.on === "stack" ? first.found : await stacked;
  if (found.verdict === "green") { stop(); await byItself; return found; }
  if (found.verdict === "red") {
    if (await belowPassed()) { stop(); await byItself; return itsOwn(found); }
    log(`CI failed on ${short(train.tip)}, this change on top of the landings ahead of it, which CI has not passed; its run by itself says whose that is`);
  }
  const alone = await byItself;
  return alone.verdict === "none" && found.verdict === "none" ? found : alone;
}
