// What Land asks the server about the people behind a change (docs/architecture/changes.md CH10): whether the Ship it
// stands on covers the commit, and, straight before the push, whether each run it carries may still land.
import type { Exec } from "../lineMerge.js";
import { verifyRebaseChain, type RebaseLink } from "./rebaseRecord.js";

type Post = (path: string, body: Record<string, unknown>) => Promise<any>;
/** The commit a person's Ship covers by itself (the one its card showed, or the one the run's own review passed after it) and the recorded rebases from it to the one landing (convex lib/shipCover.ts). */
export type Shown = { head_sha: string; rebases: RebaseLink[] };
/** Why git does not find those rebases, or null when it does. */
export type Confirm = (shown: Shown) => string | null | Promise<string | null>;

const said = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A question with fields a server may not know yet. One that names any of them in its refusal is asked without. */
export async function postKnowing(post: Post, path: string, body: Record<string, unknown>, more: Record<string, unknown>): Promise<any> {
  try { return await post(path, { ...body, ...more }); }
  catch (err) {
    if (!Object.keys(more).some((k) => said(err).includes(k))) throw err;
    return await post(path, body);
  }
}

/** A question that names the commit. */
export const postWithHead = (post: Post, path: string, body: Record<string, unknown>, head: string): Promise<any> => postKnowing(post, path, body, { head_sha: head });

/** Why a chain that starts at the commit a Ship covers is no word on `head`. */
export const uncoveredWords = (shown: Shown, head: string, why: string) =>
  `the Ship covers ${shown.head_sha.slice(0, 10)}, and git does not confirm that ${head.slice(0, 10)} is a rebase of it: ${why.replace("it must be reviewed again", "a person must answer again")}`;

/** Each recorded rebase up to `head` made again in git. */
export const confirmInGit = (exec: Exec, cwd: string, into: string, head: string) => (shown: Shown): string | null => verifyRebaseChain(exec, cwd, into, shown.rebases, shown.head_sha, head);

/** Why the Ship behind a landing does not reach `head`, checked in git, or null. */
export function uncoveredShip(exec: Exec, cwd: string, into: string, shown: Shown | null | undefined, head: string): string | null {
  const why = shown ? confirmInGit(exec, cwd, into, head)(shown) : null;
  return why && uncoveredWords(shown!, head, why);
}

/**
 * The last question before a push: why `head` of a run may not land now (`no`), or null, which marks the run as landing;
 * `mark` is what takes that back, absent where another landing of the run was marked already. A yes
 * may rest on recorded rebases (`shown`), which `confirm` checks, and one git does not find is a no that takes the mark
 * back. A batch's holder passes none for the runs it carries: each checked its own before it joined the line. No answer
 * is a no. `held` is the mark an earlier yes gave this caller: the new yes renews it. A server from before the question has nothing more to say.
 */
export async function askLanding(post: Post, runId: string, head: string, confirm?: Confirm, held?: number): Promise<{ no: string | null; mark?: number }> {
  let answer: { refused?: string | null; shown?: Shown | null; mark?: number } | null;
  try { answer = await post("/cli/workflow-runs/ask-landing", { run_id: runId, head_sha: head, going: true, ...(held === undefined ? {} : { mark: held }) }); }
  catch (err) { return /has no \/cli\/workflow-runs\/ask-landing route/.test(said(err)) ? { no: null } : { no: `whether it may land could not be asked (${said(err)})` }; }
  if (answer?.refused) return { no: answer.refused };
  const mark = answer?.mark;
  const shown = confirm && answer?.shown;
  if (!shown) return { no: null, mark };
  let why: string | null;
  try { why = await confirm(shown); } catch (err) { why = said(err); }
  if (!why) return { no: null, mark };
  await takeLandingBack(post, runId, head, mark);
  return { no: uncoveredWords(shown, head, why) };
}

/** Take the mark a yes gave back when the push or the merge did not go through, so a Drop waits for nothing. A call that fails is let go: the mark lapses by itself ten minutes after it was asked for. */
export async function takeLandingBack(post: Post, runId: string, head: string, mark: number | undefined): Promise<void> {
  await post("/cli/workflow-runs/ask-landing", { run_id: runId, head_sha: head, going: false, ...(mark === undefined ? {} : { mark }) }).catch(() => {});
}

/** One run a landing carries, by the commit asked about: its own, with `confirm`, or one of its batch. */
export type Landing = { run: string; sha: string; confirm?: Confirm };

/**
 * The runs one landing was told may land, and their marks. They are asked before the first step that reaches production,
 * so a Drop accepted by then keeps its code out of it and a later one waits, and again straight before the push.
 */
export function landingMarks(post: Post) {
  const held = new Map<string, { sha: string; mark?: number }>();
  return {
    /** Why this one may not land, or null, which marks it or renews its mark. */
    async ask({ run, sha, confirm }: Landing): Promise<string | null> {
      const was = held.get(run)?.mark;
      const { no, mark } = await askLanding(post, run, sha, confirm, was);
      // A no leaves the mark of an earlier yes, which is taken back with the rest.
      if (!no) held.set(run, { sha, mark: mark ?? was });
      return no;
    },
    /** Nothing of it lands now: every mark is taken back. */
    async release(): Promise<void> {
      const all = [...held];
      held.clear();
      for (const [run, l] of all) await takeLandingBack(post, run, l.sha, l.mark);
    },
    /** It landed: each mark stays until its run's own station ends, or lapses when this landing carried the run. */
    landed: () => held.clear(),
  };
}
