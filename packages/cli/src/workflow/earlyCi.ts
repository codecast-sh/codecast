// CI on a change while its review runs (ct-123037). `cast ci early` asks the pool as the review starts and does not
// wait; Land reads the answer later. Land and its line took a median 24 minutes of a change's 60 on 2026-12-31, and a
// change CI had not answered on could not go with the landing ahead of it. 5 of 34 reviews sent a change back, so few of
// these runs are wasted, and one that passed or failed takes the place of the run a waiting change had by itself.
//
// The commit is the one Land would push now: the change on the default branch as it is. With the default branch where it
// was, Land lands it on that pass. With it moved on, the pass lets a holder stack the change, and Land tests the tree
// that lands as before. The commit stays on land-early/<runId> until Land has used it: that branch is the only record, so
// a Land on another machine finds it too.
import { GIT_PUSH } from "../gitPush";
import { fetchOrigin, notHeld, type Exec } from "../lineMerge.js";
import { checkCi, type CheckCi } from "./checkCi";
import { carryCommits } from "./landBatch";
import { landingRequest, readGate, type LandingCiArgs } from "./landingCi";
import { trainFor } from "./trainCi";

export const earlyBranch = (runId: string) => `land-early/${runId}`;

type Where = { repository: string; runId: string; exec: Exec; at: string; into: string; post: LandingCiArgs["post"] };
/** The commit asked about, and the default branch's commit it sits on. */
export type Early = { tip: string; below: string };

const short = (sha: string) => sha.slice(0, 10);

/** Asks the pool about `head` as it would land now, and says what it did. Nothing depends on it: Land asks for what it lacks. */
export async function askEarly(o: Where & { head: string }): Promise<string> {
  const gate = await readGate(o.post, o.repository);
  if ("refused" in gate) return gate.refused;
  if (!gate.on) return `${o.repository} does not land on its CI pool's word, so CI is not asked early`;
  const train = await trainFor({ ...o, byItself: true, sleep: Bun.sleep, log: () => {} });
  if (!train) return `${short(o.head)} does not go onto ${o.into} as it is, so CI is not asked early`;
  const branch = earlyBranch(o.runId);
  const pushed = o.exec("git", [...GIT_PUSH, "-q", "--no-verify", "--force", "origin", `${train.tip}:refs/heads/${branch}`], o.at);
  if (pushed.status !== 0) return `could not push ${short(train.tip)} to ${branch}: ${pushed.stderr.trim().split("\n").pop()}`;
  const asked = await o.post("/cli/ci/request", { repository: o.repository, sha: train.tip, landing: branch, run_id: o.runId });
  return `CI (${gate.name ?? "the CI pool"}) on ${short(train.tip)} as ${branch}: ${asked.status}`;
}

/** The run's early commit, when it holds exactly the change `head` is: a fix since then makes its answer about other code. */
export function earlyRun(o: Omit<Where, "post" | "repository"> & { head: string }): Early | null {
  const git = (...a: string[]) => o.exec("git", a, o.at);
  const out = (...a: string[]) => { const r = git(...a); return r.status === 0 ? r.stdout.trim() : ""; };
  const tip = out("ls-remote", "origin", `refs/heads/${earlyBranch(o.runId)}`).split(/\s/)[0];
  if (!tip) return null;
  if (notHeld(o.exec, o.at, [tip]).length && git("fetch", "-q", "--no-write-fetch-head", "origin", tip).status !== 0) return null;
  if (fetchOrigin(o.exec, o.at, [o.into]).status !== 0) return null;
  const main = `origin/${o.into}`;
  const below = out("merge-base", tip, main), from = out("merge-base", o.head, main);
  const own = from ? out("rev-list", "--reverse", `${from}..${o.head}`).split("\n").filter(Boolean) : [];
  if (!below || !own.length) return null;
  const again = carryCommits(o.exec, o.at, below, own);
  return "tip" in again && out("rev-parse", `${again.tip}^{tree}`) === out("rev-parse", `${tip}^{tree}`) ? { tip, below } : null;
}

/** The run's early commit in place of `tip`, when it is the same commits on the same `onto` and only their commit times
 *  differ: the change flow's own rebase writes them anew. CI then answers on the run it has, finished or not; asked about
 *  the new sha it began again (chg-192, 2027-01-01: 7 minutes more, with a run of the same tree 4 minutes in). */
export function asAsked(o: Pick<Where, "exec" | "at"> & { early: Early | null; onto: string; tip: string }): string {
  if (!o.early || o.early.tip === o.tip || o.early.below !== o.onto) return o.tip;
  const read = (tip: string) => o.exec("git", ["log", "--reverse", "--format=%T%n%an%n%ae%n%at%n%B%x00", `${o.onto}..${tip}`], o.at);
  const mine = read(o.tip), asked = read(o.early.tip);
  if (mine.status !== 0 || asked.status !== 0 || !mine.stdout.trim() || mine.stdout !== asked.stdout) return o.tip;
  return o.exec("git", ["checkout", "-q", "--detach", o.early.tip], o.at).status === 0 ? o.early.tip : o.tip;
}

/** CI's word on it when it is already red, or null: a red change goes back before it waits in line. */
export async function earlyRed(o: Where & { early: Early; log: (line: string) => void }): Promise<CheckCi | null> {
  const last = landingRequest(await o.post("/cli/ci/show", { repository: o.repository, sha: o.early.tip }).catch(() => ({})));
  if (last?.status !== "completed" || last.conclusion !== "failure") return null;
  const found = await checkCi({ ...o, sha: o.early.tip, onto: o.early.below, standing: true });
  return found.verdict === "red" ? found : null;
}

/** Takes it off origin once Land has used it. Read red, it is asked no more: a session that says the test is flaky comes back to a new run. */
export function dropEarly(o: Pick<Where, "exec" | "at" | "runId">): void {
  o.exec("git", [...GIT_PUSH, "-q", "--no-verify", "origin", "--delete", earlyBranch(o.runId)], o.at);
}
