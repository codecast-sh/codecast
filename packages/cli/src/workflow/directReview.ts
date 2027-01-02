// Land's own reading of the review (docs/architecture/changes.md CH10), for a landing with no pull request. The graph
// reaches Land on a verdict, and nothing in the graph says which commit that verdict read, so Land asks the server: a
// ship covers the head it read, and any head reached from it by rebases the run recorded and git confirms. Nothing lands
// of a change a person dropped, whatever the run was made with: no other check stands on this path.
import { fetchOrigin, type Exec } from "../lineMerge.js";
import { commitUrl, message, short, tail, type MergeStationArgs, type MergeStationResult } from "./mergeStation.js";
import { confirmInGit, postWithHead, uncoveredShip, type Confirm, type Shown } from "./landingAsk.js";
import { fetchFailed } from "./fetchVisits.js";
import { verifyRebaseChain, type RebaseLink } from "./rebaseRecord.js";

/** What a station cleared to land: the commit, where it reads, whether the default branch holds it already (and as what, when a pull request's merge made another commit of it), and how the last question's rebases up to it are checked. */
export type Cleared = { head: string; url: string; merged: boolean; landed?: string; ci: any; confirm: Confirm };
type DirectReviewArgs = Pick<MergeStationArgs, "cwd" | "into" | "log">;
/** What the server says of a direct landing (convex orgLineMerge.mergeProofCore). An older server says no `closed` and no `ship`. */
type LandingProof = { closed?: string | null; ship?: { refused: string | null; shown: Shown | null }; review_required?: boolean; enforce?: boolean; unreviewed?: string | null; direct?: { review: { verdict: string; head_sha: string } | null; rebases: RebaseLink[] } };

/**
 * Why no review covers `head`, or null when it may land. A flow with no reviewer on the way to Land has nothing to
 * cover it. While the server's switch is off (`enforce`) it prints what it would refuse and lands.
 */
export function unreviewedLanding(args: DirectReviewArgs, exec: Exec, head: string, proof: LandingProof | null): string | null {
  if (!proof?.review_required || !proof.direct) return null;
  const { review, rebases } = proof.direct;
  const why = proof.unreviewed ?? (review?.verdict !== "ship" ? "no ship verdict is recorded on this run"
    : verifyRebaseChain(exec, args.cwd, args.into, rebases ?? [], review.head_sha, head)?.replace("the head CI tested", "the commit to land"));
  if (!why) return null;
  if (proof.enforce) return `no review covers ${head.slice(0, 10)}: ${why}`;
  args.log?.(`would refuse to land ${head.slice(0, 10)}, which no review covers: ${why}`);
  return null;
}

/** With no pull request the graph is the clearance: Land is reached only on the check's pass and the reviewer's
 *  approve, and its command is the default branch's own (startFacts.ts pinDirectCommands). What lands is `head`, the
 *  commit the run checked, sitting on the default branch; one origin already holds landed before. */
export async function clearDirect(args: MergeStationArgs, exec: Exec): Promise<Cleared | MergeStationResult> {
  const head = args.head?.trim() ?? "";
  if (!/^[0-9a-f]{40}$/.test(head)) return { code: 2, line: `no commit to land: ${head ? `${head} is not a full sha` : "pass the checked commit"}` };
  const fetch = fetchOrigin(exec, args.cwd, [args.into], args.wait);
  if (fetch.status !== 0) return fetchFailed(args.runDir, args.into, tail(fetch.stderr));
  if (exec("git", ["cat-file", "-e", `${head}^{commit}`], args.cwd).status !== 0) return { code: 2, line: `${short(head)} is not in ${args.cwd}` };
  const merged = exec("git", ["merge-base", "--is-ancestor", head, `origin/${args.into}`], args.cwd).status === 0;
  try {
    const proof: LandingProof | null = merged ? null : await postWithHead(args.post, "/cli/workflow-runs/merge-proof", { run_id: args.runId }, head);
    if (proof?.closed) return { code: 2, line: `${proof.closed}, so nothing of it lands` };
    const why = merged || !args.stamped ? null : unreviewedLanding(args, exec, head, proof);
    if (why) return { code: 8, line: why };
    // A run that asked a person lands only on a Ship that covers this commit.
    const unshipped = proof?.ship?.refused ?? uncoveredShip(exec, args.cwd, args.into, proof?.ship?.shown, head);
    if (unshipped) return { code: 2, line: `${unshipped}, so nothing of it lands` };
  } catch (err) { return { code: 2, line: `could not read what the review covers: ${message(err)}` }; }
  return { head, url: commitUrl(args.repository, head), merged, ci: null, confirm: confirmInGit(exec, args.cwd, args.into, head) };
}

