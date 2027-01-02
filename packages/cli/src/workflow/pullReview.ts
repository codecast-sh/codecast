// The Merge station's clearance of a pull request (flows.md FL4): green CI on its head, the reviewer's recorded ship on
// it, and the server's leave to merge. A landing with no pull request is cleared in directReview.ts.
import * as fs from "node:fs";
import * as path from "node:path";
import { handedWords, mergeOffRole } from "@codecast/shared/contracts/mergeOff";
import { fetchOrigin, landedSha, type Exec } from "../lineMerge.js";
import { runShell } from "../land/shipCheckout.js";
import type { Cleared } from "./directReview";
import { postKnowing, uncoveredWords, type Confirm } from "./landingAsk";
import { landPlace } from "./landPlace";
import { mainCheckout, trackStep, type ScratchTree } from "./mergeScratch";
import { message, short, tail, type MergeStationArgs, type MergeStationResult } from "./mergeStation";
import type { MergeProof } from "./prStation";
import { uncommittedContents } from "./uncommittedContents.js";
import { chainBetween, verifyRebaseChain, type RebaseLink, type RegeneratedRebase } from "./rebaseRecord";

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, "utf-8")); } catch { return null; }
}

/** Why recorded rebases do not lead from one commit to another, each checked in git, or null when they do. `proven` holds the regenerated ones whose generators were run already, so no caller runs them twice. */
async function chainGap(args: MergeStationArgs, exec: Exec, links: RebaseLink[], from: string, head: string, proven: Set<string>): Promise<string | null> {
  const regenerated: RegeneratedRebase[] = [];
  const unbound = verifyRebaseChain(exec, args.cwd, args.into, links, from, head, regenerated);
  if (unbound) return unbound;
  for (const r of regenerated) {
    const link = `${r.link.from} ${r.link.to}`;
    if (proven.has(link)) continue;
    const why = await proveRegenerated(args, exec, r);
    if (why) return `the recorded rebase of ${short(r.link.from)} into ${short(r.link.to)} differs from the plain rebase in ${r.files.join(", ")}, but ${why}; it must be reviewed again`;
    proven.add(link);
  }
  return null;
}

/** A pull request's clearance, read from the run's directory and the server: green CI on the head, the reviewer's
 *  recorded ship on it (or a chain of recorded rebases of it), and the server's leave to merge. One GitHub merged
 *  already, by an earlier attempt or by a person while the run went on, is cleared as the commit it landed as. */
export async function clearPullRequest(args: MergeStationArgs, exec: Exec, pr: number): Promise<Cleared | MergeStationResult> {
  const { branch, into, runDir } = args;
  const git = (cwd: string, ...a: string[]) => exec("git", a, cwd);
  const refuse = (line: string): MergeStationResult => ({ code: 2, line });
  // What cleared the run to get here, read from the run's directory alone.
  const ci = readJson(path.join(runDir, "ci.json"));
  if (!ci) return refuse(`no ci.json in ${runDir}: Merge runs after the CI station`);
  if (ci.green !== true) return refuse("ci.json says CI is not green, so nothing clears the merge");
  if (typeof ci.head_sha !== "string" || !ci.head_sha) return refuse("ci.json names no head_sha, so nothing says which head CI tested");
  const review = readJson(path.join(runDir, "review.json"));
  if (!review) return refuse(`no review.json in ${runDir}: Merge runs after the review station`);
  if (review.verdict !== "ship") return refuse(`review.json says ${review.verdict ?? "nothing"}, so nothing clears the merge`);
  if (typeof review.head_sha !== "string" || !review.head_sha) return refuse("review.json names no head_sha, so nothing says which head the reviewer read");

  const view = exec("gh", ["pr", "view", String(pr), "--json", "state,headRefOid,url"], args.cwd);
  let info: { state?: string; headRefOid?: string; url?: string };
  try { info = JSON.parse(view.stdout); } catch { return refuse(`gh pr view ${pr} failed: ${tail(view.stderr || view.stdout)}`); }
  const url = info.url ?? `#${pr}`;
  const merged = info.state === "MERGED";
  if (!merged && (info.state !== "OPEN" || !info.headRefOid)) return refuse(`pull request #${pr} is ${String(info.state ?? "unreadable").toLowerCase()}`);
  // Only the head CI tested merges, and a run resumed on an older ci.json is never cleared on it.
  const head: string = ci.head_sha;
  if (!merged && info.headRefOid !== head) return { code: 3, line: `pull request #${pr} is at ${short(info.headRefOid!)}, but CI tested ${short(head)}; test the new head` };
  // Only a head the reviewer read merges: the head the server recorded the reviewer reading, or a chain of recorded
  // rebases of it, each link re-derived here, since a record proves nothing by itself. review.json routes the graph;
  // it is never what binds the review to a head.
  let proof: MergeProof;
  try { proof = await args.post("/cli/workflow-runs/merge-proof", { run_id: args.runId }); } catch (err) { return refuse(message(err)); }
  if (!proof?.review) return refuse("no reviewer verdict was recorded on the run in this attempt");
  if (proof.review.verdict !== "ship") return refuse(`the reviewer recorded ${proof.review.verdict} on the run, so nothing clears the merge`);
  const reviewed = proof.review.head_sha;
  const proven = new Set<string>();
  const confirm: Confirm = (shown) => chainGap(args, exec, shown.rebases, shown.head_sha, head, proven);
  if (!merged) {
    const fetch = fetchOrigin(exec, args.cwd, [into, branch], args.wait);
    if (fetch.status !== 0) return refuse(`git fetch origin ${into} ${branch} failed: ${tail(fetch.stderr)}`);
    const pushed = git(args.cwd, "rev-parse", `origin/${branch}`).stdout.trim();
    if (pushed !== head) return { code: 3, line: `origin/${branch} is at ${short(pushed) || "nothing"}, but CI tested ${short(head)}; test the new head` };
    const unbound = await confirm({ head_sha: reviewed, rebases: proof.rebases ?? [] });
    if (unbound) return refuse(unbound);
    // An approval of the CI edit given in another run stands on the commit its card showed, whoever started this one.
    const edit = proof.ci_held?.held ? proof.ci_held.shown : undefined;
    const moved = edit && await confirm(edit);
    if (moved) return refuse(uncoveredWords(edit!, head, moved));
  } else if (reviewed !== head && !chainBetween(proof.rebases ?? [], reviewed, head)) {
    return refuse(`the reviewer read ${short(reviewed)}, not the head that merged (${short(head)})`);
  }
  const onMain = merged ? landedSha(exec, args.cwd, String(pr), into, args.wait) : null;
  if (onMain && "reason" in onMain) return refuse(onMain.reason);
  const as = onMain ? { merged_sha: onMain.sha } : {};

  try {
    await postKnowing(args.post, "/cli/workflow-runs/clear", {
      run_id: args.runId, head_sha: head, ...(ci.ci_changed === true ? { ci_changed: true } : {}),
      why: `CI green on ${short(head)}${ci.tested_main_sha ? ` against ${short(String(ci.tested_main_sha))}` : ""} and the review said ship`,
    }, as);
    const check = await postKnowing(args.post, "/cli/line/merge/check", { run_id: args.runId }, { head_sha: head, ...as });
    const role = check?.role?.handle;
    if (role && check.on === false && mergeOffRole(check.reason) === role) return { code: 5, line: handedWords(role, check.reason) };
    if (!check?.allowed) return refuse(check?.reason ?? "the server did not allow the merge");
    // A Ship that covers another commit covers this one only through rebases git confirms.
    const shown = check.authorized?.shown;
    const gap = shown && !merged ? await confirm(shown) : null;
    if (gap) return refuse(uncoveredWords(shown, head, gap));
  } catch (err) {
    return refuse(message(err));
  }
  return { head, url, merged, ...(onMain ? { landed: onMain.sha } : {}), ci, confirm };
}

/** Why a regenerated rebase's generated files are not what main's generators write at its head, or null when they
 *  are: the generators run in a worktree of the head, set up as the station's own, and must write nothing new. A tree
 *  that cannot be made, a generator that fails or one that moves the tree fails closed. */
async function proveRegenerated(args: MergeStationArgs, exec: Exec, r: RegeneratedRebase): Promise<string | null> {
  const log = args.log ?? (() => {});
  const git = (cwd: string, ...a: string[]) => exec("git", a, cwd);
  let tree: ScratchTree;
  try { tree = await (args.scratch ?? landPlace({ log, park: `origin/${args.into}` }))(mainCheckout(args.cwd), r.link.to); } catch (err) {
    return `no worktree could be made to run their generators in (${message(err)})`;
  }
  try {
    log(`checking that ${r.files.join(", ")} at ${short(r.link.to)} are what ${r.generators.map((g) => g.run).join(", ")} write`);
    await tree.setup();
    const before = uncommittedContents(exec, tree.path);
    for (const g of r.generators) {
      const run = await (args.runStep ?? runShell)(g.run, tree.path, log, {}, trackStep);
      if (run.code !== 0) return `${g.run} failed there (exit ${run.code}): ${tail(run.output) || "no output"}`;
    }
    if (git(tree.path, "rev-parse", "HEAD").stdout.trim() !== r.link.to) return "a generator moved the tree off it";
    const after = uncommittedContents(exec, tree.path);
    const written = [...new Set([...before.keys(), ...after.keys()])].filter((f) => before.get(f) !== after.get(f));
    return written.length ? `their generators write ${written.slice(0, 5).join(", ")} differently` : null;
  } catch (err) {
    return `their generators could not be run (${message(err)})`;
  } finally {
    await tree.release();
  }
}
