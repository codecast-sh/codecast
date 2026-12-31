// CI for a landing that waits in line, on the tree it is expected to land as (ct-122624): what the holder is landing,
// then every landing waiting ahead that it does not carry, then its own commits, stacked as a holder stacks a batch (landBatch.ts stackMates).
// The same commits on the same top are the same shas on any machine (carryCommits), so once those ahead have landed,
// the commit this run rebases to is the one CI judged, and it lands on that pass with no CI run at its turn
// (landSplit.ts provenStack). Tested alone and again in its batch, a change spent 12 to 25 minutes at Land (2026-12-31).
//
// It is a guess: a landing ahead may go red, leave or conflict. Then this one's pass still says it works with others,
// and its turn runs CI on the batch as before.
import { contentsHeld, fetchOrigin, notHeld, undoneChanges, type Exec } from "../lineMerge.js";
import { LANDING_HOLDER, carries, landBranch, stackMates, topBranch, type LandingNote, type Mate } from "./landBatch";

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
