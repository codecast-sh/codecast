// Codecast's `approval` status on a pull request (ct-100350; the plan's "When a person is asked", sd-4635, sd-4636).
//
// A change to an opted-in repository that edits a judged path (main's judges file) or that its review calls a
// mechanism needs a person's approval before it merges. Codecast holds that rule, not the branch: it works the
// status out from GitHub and its own records on every push, card answer and Ship press, posts it from its app, and
// merges as its app only when the rule holds (mergeAsApp, `cast pr merge --as-app`).
//
//   approval   a person's click on Ship in codecast that listed the judged files beside the button, tied to the
//              judged diff of the first head the run's PR station pushed; or a person's Ship (or Approve merge) on
//              the run's card. An agent, a role or a policy never approves. Never the run's starter as such: agents
//              start runs as the human.
//   carry      an approval holds while the patch id (lib/judgedDiff.ts) of the diff it approved is unchanged: a rebase
//              keeps it, a changed diff asks again. Judged-file approvals (a press, a card about the judged files)
//              bind to the judged diff; one that read the change whole (a mechanism, no review to say, the run's
//              card) binds to the pull request's whole diff, so any code change asks it again.
//   mechanism  the reviewer's answer counts only from a reviewer station codecast saw finish, on the head (or a head
//              the run's own rebase made of it). Until one exists the status is pending: there is no default.
//   no run     a pull request no codecast run is behind (Dependabot's, a bot's, one opened in GitHub's UI) is read by
//              codecast's automatic review (lib/automaticReview.ts), one model call on the server over the diff of the
//              head being evaluated. One evaluation claims the head (claimAutomaticReview) and the first answer stored
//              for it counts; with none (no mechanism file, too large, a failure, no budget) a person reads it whole.
//              A mechanism answer, on any head, holds the pull request (approval.held): every evaluation, a codecast
//              run's included, is a person's until a person approves it on a card (lib/automaticReviewHold.ts).
//   revert     a Release Captain's revert (the run's role, and git's revert line on its commits) merges on CI's
//              required checks alone; no revert is recognised from its diff.
//   who        the status names the person a card goes to: a judged file the press did not list, the person who
//              pressed; other work, its Requested-by person, else the session's owner, else the area's owner from the
//              owners file beside the judges file (`<path-prefix> <user id> <name>`), else the pull request's
//              author; a mechanism, an engineer or that owner.
//
//   landing    a run that lands with no pull request (one commit squashed onto main's tip, pushed for CI, then main
//              fast-forwarded to it) reports each push (orgLineMerge.recordRunLanding). The same rule reads the change from
//              GitHub's comparison of the default branch with that commit and posts the same status on it; the run, never a
//              pull request number, keys its press, approvals and cards. A commit carried onto a newer main is the first one
//              through a recorded rebase. Another run of the same task (one that stopped and was run again) carries the
//              approvals of an unchanged diff, and a Revise or Drop on any of them takes back the task's. A commit no run reported is not evaluated at all: nothing posts on it.
//
// Nothing posts for a repository until an admin opts it in (setGate), "shadow" first, under its own context.
import { publicPersonName } from "./lib/personNaming";
import { appMergeRefusal, mergeStandingFor } from "./lib/mergeStanding";
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, mutation, query } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { getAuthUserId } from "@convex-dev/auth/server";
import { verifyApiToken } from "./apiTokens";
import { normalizeRepository, repositoryKeyOfRemote } from "@codecast/shared/contracts";
import { canAccessConversation } from "./lib/access";
import { requireInstallationRevoker } from "./githubApp";
import { patchPullRequest } from "./prShepherd";
import { listOpenPRs } from "./prBaseSweep";
import { coversHead, runAttempt } from "./orgLineMerge";
import { approvalContext, askerOf, changeJudgedFiles, gateOf, givenOn, isCam, isReleaseCaptain, landingApprovals, mayReadGate, preBuildYes } from "./lib/changeApprovalRows";
import { pullBranch } from "./lib/changeBranch";
import { holderOf, mayLand } from "./lib/changeGate";
import { changeOpen, changeRefusal, isDropped, liveRunOfChange, requireChange } from "./lib/codeChangeRead";
import { resolveChangeCore } from "./lib/codeChangeWrite";
import { prByNumber } from "./lib/gitRefs";
import { AGENT_TAB_REFUSED } from "./lib/answerRoute";
import { mergeAsked } from "./lib/mergeAsked";
import { changesOfSession } from "./lib/pressedChange";
import { shipsChange } from "./lib/runGraph";
import { askReviewForMechanism, cardPeople, cardStale, postApprovalCard, withdrawApprovalCard, type CardReason } from "./lib/changeApprovalCards";
import { automaticOutcome, automaticReviewFor, claimHead, countedWithoutRun, type Claim } from "./lib/automaticReviewHold";
import { automaticReviewValidator } from "./lib/automaticReviewValidator";
import { GITHUB, rest } from "./lib/githubRest";
import { runBehindPullRequest, worksOnRepository } from "./lib/runRepository";
import { readLanding, readPull, shownStatus, wholeKey } from "./lib/changeApprovalReads";
import { getInstallationToken } from "./lib/githubAppToken";

/** GitHub cuts a status description at 140 characters. */
const DESCRIPTION_MAX = 140;

// ── The rule ──

export type ApprovalFacts =
  | { opted: false }
  /** Why it may not land at all, in words (lib/changeGate mayLand): whatever approved it, and nobody is asked. */
  | { opted: true; barred: string }
  | { opted: true; unreadable: string; card?: { who: string; ref: string } | null; held?: string; needs?: { review: string; held?: string } }
  | {
      opted: true;
      judged: string[];
      /** A revert the Release Captain's run made: CI's required checks alone decide it. */
      captain_revert?: boolean;
      /**
       * The codecast run behind the pull request, whose review gives the mechanism answer: "live" while its reviewer can
       * still record one (the run is pending or running), "ended" once it cannot; false with no run behind it.
       */
      run: "live" | "ended" | false;
      /** The review's answer: true a mechanism, false not, null not said (or not yet seen finished). */
      mechanism: boolean | null;
      /** The answer is codecast's automatic review's, with no run behind the pull request. */
      automatic?: boolean;
      /** The automatic review gave no answer for this head, and why. */
      review_failed?: string;
      /** An automatic review called a head of this pull request a mechanism, and no person has approved since. */
      held?: string;
      /** A person's yes on a card that read the change whole, for this whole diff: it covers a mechanism too. */
      card?: { who: string; ref: string } | null;
      /** What covers this judged diff's files, never a mechanism: a Ship press, a card that asked about them, an engineer's pre-build yes. */
      press?: { who: string; ref?: string } | null;
      /** Who a card goes to, by name, for each question a person may be asked. */
      needs: { judged: string; mechanism: string; review: string; held?: string };
    };

export type ApprovalVerdict = { state: "success" | "pending"; description: string };

const fit = (s: string) => (s.length <= DESCRIPTION_MAX ? s : `${s.slice(0, DESCRIPTION_MAX - 1)}…`);

/** "a, b (+3)": as many judged paths as fit in a status line. */
function pathList(paths: string[], room: number): string {
  const shown: string[] = [];
  for (const p of paths) {
    const more = paths.length - shown.length - 1;
    const next = [...shown, p].join(", ") + (more > 0 ? ` (+${more})` : "");
    if (next.length > room && shown.length) break;
    shown.push(p);
  }
  const rest = paths.length - shown.length;
  return shown.join(", ") + (rest > 0 ? ` (+${rest})` : "");
}

/**
 * The status, from what was read. Nothing is success before the review's mechanism answer exists, a revert aside. A
 * person's card answer covers the change whole; a Ship press covers the judged files it listed, never a mechanism.
 */
export function decide(f: ApprovalFacts): ApprovalVerdict | null {
  if (!f.opted) return null;
  if ("barred" in f) return { state: "pending", description: fit(f.barred) };
  const approved = (c: { who: string; ref: string }): ApprovalVerdict => ({ state: "success", description: fit(`approved by ${c.who} (${c.ref})`) });
  // A hold outranks any approval of the change, a whole-diff one included: only clearing it releases the pull request.
  const heldWaits = (): ApprovalVerdict => ({ state: "pending", description: fit(`needs a review by ${f.needs?.held ?? f.needs?.review ?? "a person"}: ${f.held}`) });
  if ("unreadable" in f) return f.held ? heldWaits() : f.card ? approved(f.card) : { state: "pending", description: fit(`could not read ${f.unreadable}; a person approves`) };
  if (f.captain_revert) return { state: "success", description: "the Release Captain's revert: CI's required checks decide" };
  // No codecast run, and no automatic review has answered for this head yet (another evaluation is reading it): it waits,
  // and nobody is asked. A review that never answers fails closed (claimAutomaticReview), never waits for ever.
  if (!f.run) {
    if (f.held) return heldWaits();
    if (f.card) return approved(f.card);
    return { state: "pending", description: "waiting for codecast's automatic review" };
  }
  if (f.mechanism === null) {
    if (f.run === "live") return { state: "pending", description: "waiting for the review's mechanism answer" };
    if (f.held) return heldWaits();
    // The run ended with no answer, so its reviewer can no longer give one: a person reads it whole (the card). The
    // automatic review that could not answer fails closed the same way, saying why.
    if (f.card) return approved(f.card);
    return { state: "pending", description: fit(`needs a review by ${f.needs.review}: ${f.review_failed ? `the automatic review could not answer (${f.review_failed})` : "the review gave no mechanism answer"}`) };
  }
  // A hold waits for a person to clear it on its card (changeApprovalRows mayClearHold): no other approval answers it.
  if (f.held) return heldWaits();
  if (!f.judged.length && !f.mechanism) return { state: "success", description: f.automatic ? "no judged paths; the automatic review: not a mechanism" : "no judged paths; the review: not a mechanism" };
  if (f.card) return approved(f.card);
  if (f.mechanism) return { state: "pending", description: fit(`needs ${f.needs.mechanism}: the review called it a mechanism`) };
  if (f.press) return { state: "success", description: fit(`approved by ${f.press.who} (${f.press.ref ?? "Ship press"})`) };
  const head = `needs ${f.needs.judged}: edits `;
  return { state: "pending", description: fit(head + pathList(f.judged, DESCRIPTION_MAX - head.length)) };
}


/**
 * The question a pending status puts to a person, which their approval card asks, or null when it waits on nobody: a
 * review that can still give its mechanism answer is asked again, never a person, and a pull request no run is behind
 * waits for the automatic review's answer. A review that can no longer answer is a person's card.
 */
export function cardReason(f: ApprovalFacts): CardReason | null {
  if (!f.opted || "barred" in f) return null;
  // A hold is asked on its own card (to.held, never the author) whatever else is true.
  if ("unreadable" in f) return f.held ? "held" : f.card ? null : "unreadable";
  if (f.captain_revert) return null;
  if (!f.run) return null;
  if (f.mechanism === null) return f.run !== "ended" ? null : f.held ? "held" : !f.card ? "review" : null;
  // A hold is asked on its own card whatever else approved the change (decide).
  if (f.held) return "held";
  if (f.card) return null;
  if (f.mechanism) return "mechanism";
  return f.judged.length && !f.press ? "judged" : null;
}

/** Why a token cannot post statuses, or null when it can or nobody recorded what it may do. */
export function statusesRefusal(permissions: Record<string, string> | undefined): string | null {
  if (!permissions) return null;
  return permissions.statuses === "write" ? null : "codecast's GitHub app has no statuses: write here yet; the status was not posted";
}

// ── The work ──

export type Evaluation = { opted: false } | { opted: true; open: false } | ({ opted: true; open: true; head_sha: string; context: string; posted: boolean; unchanged?: boolean; reason?: string } & ApprovalVerdict);

/** What an evaluation is about: a pull request, or a run's landing commit (no pull request). */
type Subject = { pr_number: number } | { run_id: Id<"workflow_runs"> };

async function evaluateCore(ctx: any, args: { repository: string; post: boolean } & Subject): Promise<Evaluation & { token?: string }> {
  const repository = normalizeRepository(args.repository);
  const gate: any = await ctx.runQuery(internal.changeApprovals.gateFor, { repository });
  if (!gate) return { opted: false };
  // A landing is read at the sha its run holds now, while the run can still land it.
  const landing: { sha: string; title: string; first_sha?: string } | null = "run_id" in args ? await ctx.runQuery(internal.changeApprovals.landingOf, { repository, run_id: args.run_id }) : null;
  if ("run_id" in args && !landing) return { opted: true, open: false };
  const subject: Subject = "run_id" in args ? { run_id: args.run_id } : { pr_number: args.pr_number };
  const minted: { token: string; permissions?: Record<string, string> } = await getInstallationToken(ctx, { installation_id: gate.installation_id });
  const read = landing ? await readLanding(repository, landing.sha, minted.token, gate.judges_path, landing.title) : await readPull(repository, (subject as { pr_number: number }).pr_number, minted.token, gate.judges_path);
  if (!read.open) return { opted: true, open: false };
  // A landing carried off its first commit: that commit's judged diff, which a press or a pre-build yes approved, is read
  // too, so a recorded rebase binds them only when the diff it made is the same one (settle firstHead).
  const first = landing?.first_sha && !("unreadable" in read) ? await readLanding(repository, landing.first_sha, minted.token, gate.judges_path, landing.title) : null;
  const first_key = first?.open && !("unreadable" in first) ? first.key : undefined;
  // No codecast run behind it: the automatic review reads this head, once (lib/automaticReviewHold.ts). A landing
  // always has its run.
  const automatic = "unreadable" in read || !("pr_number" in subject) ? undefined : await automaticReviewFor(ctx, {
    repository, pr_number: subject.pr_number, head_sha: read.head_sha, base_sha: read.base_sha, paths: read.paths,
    default_branch: read.default_branch, mechanism_path: read.mechanism_path, token: minted.token,
  });
  const verdict: ApprovalVerdict & { context: string } = await ctx.runMutation(internal.changeApprovals.settle, {
    repository, ...subject, head_sha: read.head_sha,
    ...(automatic ? { automatic } : {}), ...(first_key !== undefined ? { first_key } : {}),
    ...("unreadable" in read ? { unreadable: read.unreadable } : {
      judged: read.judged, key: read.key, ...(read.whole_key ? { whole_key: read.whole_key } : {}),
      ...(read.reverts ? { reverts: true } : {}),
      ...(read.requested_by ? { requested_by: read.requested_by } : {}),
    }),
    ...(read.judges ? { judges: read.judges } : {}),
    people: {
      title: read.people.title,
      ...(read.people.author_login ? { author_login: read.people.author_login } : {}),
      ...(read.people.area_owner ? { area_owner: read.people.area_owner } : {}),
      // Not read is not "no engineers": the gate keeps the list it last read.
      ...(read.people.engineers ? { engineers: read.people.engineers } : {}),
    },
  });
  const done = { opted: true as const, open: true as const, head_sha: read.head_sha, token: minted.token, ...verdict };
  if (!args.post) return { ...done, posted: false };
  const refusal = statusesRefusal(minted.permissions);
  const unposted = async (reason: string) => {
    await ctx.runMutation(internal.changeApprovals.noteUnposted, { repository, ...subject, head_sha: read.head_sha, reason: fit(reason) });
    return { ...done, posted: false, reason };
  };
  if (refusal) return unposted(refusal);
  try {
    // Idempotent against what GitHub shows now, never a record of an earlier post: overlapping evaluations can post
    // in either order, and whichever landed last, the next evaluation (the sweep at the latest) reads it and corrects it.
    const shown = await shownStatus(repository, read.head_sha, verdict.context, minted.token);
    if (shown?.state === verdict.state && shown.description === verdict.description) return { ...done, posted: true, unchanged: true };
    await rest(`${GITHUB}/repos/${repository}/statuses/${read.head_sha}`, minted.token, { method: "POST", body: { state: verdict.state, description: verdict.description, context: verdict.context } });
  } catch (error) {
    return unposted(`status not posted: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { ...done, posted: true };
}

/** Work a pull request's status out and, with `post`, post it from the app. Every trigger lands here. */
export const evaluate = internalAction({
  args: { repository: v.string(), pr_number: v.number(), post: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Evaluation> => {
    const { token: _token, ...out } = await evaluateCore(ctx, { ...args, post: args.post ?? true }) as any;
    return out;
  },
});

/**
 * Work a run's landing commit's status out and, with `post`, post it on the commit from the app. `sha` is the one the
 * trigger saw: when the run has moved on to another, the evaluation scheduled for that one posts instead.
 */
export const evaluateLanding = internalAction({
  args: { repository: v.string(), run_id: v.id("workflow_runs"), sha: v.optional(v.string()), post: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Evaluation> => {
    const { token: _token, ...out } = await evaluateCore(ctx, { repository: args.repository, run_id: args.run_id, post: args.post ?? true }) as any;
    return out;
  },
});

/**
 * The landing an evaluation reads: the run's current landing sha in this repository, the title its card shows (the
 * task's, else the flow's), and the first sha when the landing has moved off it, or null when there is nothing to land
 * any more (the run finished, or failed with its change still open to another try, or its merge landed that sha).
 */
export const landingOf = internalQuery({
  args: { repository: v.string(), run_id: v.id("workflow_runs") },
  handler: async (ctx, args): Promise<{ sha: string; title: string; first_sha?: string } | null> => {
    const run: any = await ctx.db.get(args.run_id);
    const landing = run?.landing;
    if (!landing || normalizeRepository(landing.repository) !== normalizeRepository(args.repository)) return null;
    if (run.status === "completed" || run.merge?.sha === landing.sha) return null;
    // A run whose account does not work on the repository says nothing about its commits.
    if (!(await worksOnRepository(ctx, run.user_id, args.repository))) return null;
    // One a Drop stopped still says so on its commit, which an earlier approval may have cleared.
    if (run.status === "failed" && !(await barredFrom(ctx, run, { head_sha: landing.sha }))) return null;
    return { sha: landing.sha, title: await landingTitle(ctx, run), ...(landing.first_sha !== landing.sha ? { first_sha: landing.first_sha } : {}) };
  },
});

/**
 * The live landing runs of a repository the sweep works out again: those whose current commit has no settled success
 * (never evaluated, an evaluation that failed or could not post, or one still waiting), at most SWEEP_PRS a status.
 */
export const sweepLandings = internalQuery({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<Array<Id<"workflow_runs">>> => {
    const live: any[] = [];
    for (const status of ["running", "pending"] as const) {
      live.push(...await ctx.db.query("workflow_runs").withIndex("by_landing", (q) => q.eq("landing.repository", args.repository).eq("status", status)).take(SWEEP_PRS));
    }
    const settled = (run: any) => run.landing.approval?.head_sha === run.landing.sha && run.landing.approval.state === "success";
    return live.filter((run) => run.merge?.sha !== run.landing.sha && !settled(run)).map((run) => run._id);
  },
});

async function landingTitle(ctx: { db: any }, run: any): Promise<string> {
  // The change's own title, since a task can hold several.
  const change = run.change_id ? await ctx.db.get(run.change_id) : null;
  if (change?.title) return String(change.title);
  const task: any = run.task_id ? await ctx.db.get(run.task_id) : null;
  if (task?.title) return String(task.title);
  const workflow: any = run.workflow_id ? await ctx.db.get(run.workflow_id) : null;
  return String(workflow?.name ?? "");
}

/** How many open pull requests one sweep reads per repository, and how far apart their reads start. */
const SWEEP_PRS = 100;
const SWEEP_SPACING_MS = 3_000;

/**
 * The periodic sweep (crons.ts): every opted-in repository's open pull requests, and its live landings not yet at
 * success, are worked out again, so a dropped webhook, a failed evaluation or a deploy mid-event never leaves one pending
 * with nobody told. Reads start a few seconds apart, and a status GitHub already shows the same is not posted again.
 */
export const sweep = internalAction({
  args: {},
  handler: async (ctx): Promise<{ repositories: number; pulls: number; landings: number }> => {
    const repositories: string[] = await ctx.runQuery(internal.changeApprovals.optedRepositories, {});
    let n = 0;
    let pulls = 0;
    for (const repository of repositories) {
      const numbers = await openNumbers(ctx, repository);
      for (const pr_number of numbers.slice(0, SWEEP_PRS)) {
        pulls++;
        await ctx.scheduler.runAfter(n++ * SWEEP_SPACING_MS, internal.changeApprovals.evaluate, { repository, pr_number, post: true });
      }
      const runs: Array<Id<"workflow_runs">> = await ctx.runQuery(internal.changeApprovals.sweepLandings, { repository });
      for (const run_id of runs) await ctx.scheduler.runAfter(n++ * SWEEP_SPACING_MS, internal.changeApprovals.evaluateLanding, { repository, run_id, post: true });
    }
    return { repositories: repositories.length, pulls, landings: n - pulls };
  },
});

/** Every repository an installation opted in, once each. */
export const optedRepositories = internalQuery({
  args: {},
  handler: async (ctx): Promise<string[]> => {
    const rows = await ctx.db.query("github_app_installations").take(1000);
    return [...new Set(rows.filter((r) => !r.suspended_at).flatMap((r) => (r.approval_gate ?? []).map((g) => normalizeRepository(g.repository))))];
  },
});

/** The numbers of a repository's open pull requests, listed a page at a time (prBaseSweep.listOpenPRs). */
async function openNumbers(ctx: { runQuery: any }, repository: string): Promise<number[]> {
  return [...new Set((await listOpenPRs(ctx, repository)).map((pr) => pr.number))];
}

/** Re-post every open pull request of a repository: main's judges file changed under them. */
export const evaluateOpen = internalAction({
  args: { repository: v.string() },
  handler: async (ctx, args): Promise<{ posted: number }> => {
    const numbers = await openNumbers(ctx, normalizeRepository(args.repository));
    for (const n of numbers) await ctx.scheduler.runAfter(0, internal.changeApprovals.evaluate, { repository: args.repository, pr_number: n, post: true });
    return { posted: numbers.length };
  },
});

/** One evaluation claims a head before it calls the model (lib/automaticReviewHold.ts claimHead). */
export const claimAutomaticReview = internalMutation({
  args: { repository: v.string(), pr_number: v.number(), head_sha: v.string() },
  handler: async (ctx, args): Promise<Claim> => claimHead(ctx, args),
});

export const gateFor = internalQuery({
  args: { repository: v.string() },
  handler: async (ctx, args) => gateOf(ctx, args.repository),
});

const nameOf = async (ctx: any, userId: Id<"users"> | undefined): Promise<string> => {
  const u: any = userId ? await ctx.db.get(userId) : null;
  return publicPersonName(u) ?? "a person";
};

/**
 * The review's mechanism answer, when it counts: recorded by the reviewer's own session in this attempt
 * (orgLineMerge.recordReviewVerdictCore), on a reviewer station codecast saw finish, about this head or one the run's
 * own rebase made of it. Anything less is not said.
 */
export function mechanismOf(run: any, head: string): boolean | null {
  const r = run.review_verdict;
  const attempt = runAttempt(run);
  if (!r || r.attempt !== attempt || typeof r.mechanism !== "boolean") return null;
  const station = (run.node_statuses ?? []).find((n: any) => n.node_id === r.node_id);
  if (!station || station.status !== "completed" || !station.session_id || (station.started_at ?? 0) < attempt) return null;
  if (!coversHead(run, attempt, r.head_sha, head)) return null;
  return r.mechanism;
}

/**
 * Why nothing of a run or a pull request may land, as its status says it, or null while it may: its branch was a dropped
 * change's, or the run behind it is refused at every door (mayLand). It stands on GitHub, where the repository's people
 * read it, so a change that is one person's alone is not named.
 */
export async function barredFrom(ctx: any, run: Doc<"workflow_runs"> | null, at: { head_sha?: string; pull?: { repository: string; number: number } }): Promise<string | null> {
  const pull = at.pull ? await prByNumber(ctx, at.pull.repository, at.pull.number) : null;
  const branch = pull && pullBranch(pull, new Set());
  const holder = branch ? await holderOf(ctx, pull!.repository, branch) : null;
  if (holder && isDropped(holder)) return `${holder.workspace.startsWith("team:") ? holder.short_id : "its change"} was dropped`;
  if (!run || !(run.change_id || (await shipsChange(ctx, run)))) return null;
  const refused = await mayLand(ctx, run, at.head_sha);
  return refused && !run.workspace?.startsWith("team:") ? refused.replace(/\bchg-\d+\b/g, "its change") : refused;
}

/**
 * The press a landing run nobody's press started stands on: one an earlier run of its task took and never tied, since it
 * stopped before it pushed a landing. A press for a change is the next run's alone (changes.md CH10).
 */
async function untiedPress(ctx: any, run: Doc<"workflow_runs">): Promise<Doc<"change_approvals"> | null> {
  if (run.change_id) return null;
  return (await landingApprovals(ctx, run)).filter((a) => a.source === "ship_press" && a.judged_key === undefined && !a.revoked_at).sort((a, b) => b.created_at - a.created_at)[0] ?? null;
}

/**
 * The records half of a status: the run behind the change and its review's answer, a Ship press tied to the judged
 * diff of the first head the run pushed, the approvals for this diff (a card approves only the diff it was stamped
 * with), and the verdict, stored on the pull request's rows. A landing (`run_id`, no pull request) is the same rule
 * keyed by its run: the press ties to the first landing sha or a recorded rebase of it, approvals are the run's, and
 * the verdict is stored on the run's landing.
 */
export const settle = internalMutation({
  args: {
    repository: v.string(),
    pr_number: v.optional(v.number()),
    run_id: v.optional(v.id("workflow_runs")),
    head_sha: v.string(),
    unreadable: v.optional(v.string()),
    judged: v.optional(v.array(v.string())),
    key: v.optional(v.string()),
    whole_key: v.optional(v.string()),
    reverts: v.optional(v.boolean()),
    requested_by: v.optional(v.string()),
    judges: v.optional(v.array(v.string())),
    automatic: v.optional(automaticReviewValidator),
    // A landing moved off its first commit: the judged-diff key of that first commit, read with this one (evaluateCore).
    first_key: v.optional(v.string()),
    people: v.optional(v.object({
      title: v.string(),
      author_login: v.optional(v.string()),
      area_owner: v.optional(v.object({ user_id: v.string(), name: v.string() })),
      engineers: v.optional(v.array(v.object({ user_id: v.string(), name: v.string() }))),
    })),
  },
  handler: async (ctx, args): Promise<ApprovalVerdict & { context: string }> => {
    const repository = normalizeRepository(args.repository);
    const gate = await gateOf(ctx, repository);
    if (!gate) throw new Error(`${repository} is not opted in to the approval status`);
    const readEngineers = args.people?.engineers;
    if ((args.judges && JSON.stringify(args.judges) !== JSON.stringify(gate.judges ?? null)) || (readEngineers && JSON.stringify(readEngineers) !== JSON.stringify(gate.engineers ?? null))) {
      const row = await ctx.db.get(gate.installation_row);
      if (row) await ctx.db.patch(row._id, { approval_gate: (row.approval_gate ?? []).map((g) => (normalizeRepository(g.repository) === repository ? { ...g, ...(args.judges ? { judges: args.judges } : {}), ...(readEngineers ? { engineers: readEngineers } : {}) } : g)) });
    }
    const landing = args.run_id !== undefined;
    if (landing === (args.pr_number !== undefined)) throw new Error("settle names a pull request or a run's landing, one of them");
    const run: any = landing
      ? await ctx.db.get(args.run_id!)
      : await runBehindPullRequest(ctx, repository, args.pr_number!);
    const context = approvalContext(gate.mode);
    if (landing && (!run?.landing || normalizeRepository(run.landing.repository) !== repository)) throw new Error(`run ${args.run_id} has no landing in ${repository}`);
    // The run moved on to another landing commit while this one was read: that one's evaluation settles it.
    if (landing && run.landing.sha !== args.head_sha) return { state: "pending", description: fit(`replaced by ${run.landing.sha.slice(0, 10)}`), context };
    const name = landing ? `${repository}@${args.head_sha.slice(0, 10)}` : `${repository}#${args.pr_number}`;
    const byPr = landing ? {} : { pr_number: args.pr_number! };
    const key = args.key;
    const judged = args.judged ?? [];
    // The first head the run pushed: a Ship press and an engineer's pre-build yes bind to its judged diff. A landing
    // commit carried onto a newer main by a recorded rebase is still that head, but only when its judged diff is the
    // first commit's: a rebase record is the runner's claim, never checked here (orgLineMerge.recordStationRebaseCore),
    // so a claimed link to a different diff binds nothing and a person is asked again.
    const firstHead = (head: string) => (landing
      ? head === run.landing.first_sha || (args.first_key !== undefined && args.first_key === args.key && coversHead(run, runAttempt(run), run.landing.first_sha, head))
      : run?.pr?.first_head_sha === head);

    const barred = await barredFrom(ctx, run, { head_sha: args.head_sha, ...(landing ? {} : { pull: { repository, number: args.pr_number! } }) });
    if (run && key !== undefined && !barred) {
      const press: any = run.pressed_approval_id ? await ctx.db.get(run.pressed_approval_id) : landing ? await untiedPress(ctx, run) : null;
      if (press && !press.revoked_at && press.judged_key === undefined && firstHead(args.head_sha) && judged.every((p) => press.files.includes(p))) {
        await ctx.db.patch(press._id, { ...byPr, judged_key: key, head_sha: args.head_sha, ...givenOn(run) });
      }
    }

    // A change Cam asked for (codecast's own record of who asked, never a commit trailer): an engineer's in-person yes
    // before the build approves its judged files, bound to the judged diff the run first pushed; never a mechanism.
    const engineers = args.people?.engineers ?? gate.engineers ?? [];
    const camAsked = !!run && isCam(await askerOf(ctx, run));
    const engineerYes = camAsked ? await preBuildYes(ctx, run, engineers) : null;
    if (engineerYes && key !== undefined && !barred && firstHead(args.head_sha)) {
      const tied = await ctx.db.query("change_approvals").withIndex("by_run", (q) => q.eq("workflow_run_id", run._id)).collect();
      if (!tied.some((a) => a.source === "engineer_yes" && String(a.decision_id) === String(engineerYes.decision_id))) {
        await ctx.db.insert("change_approvals", {
          repository, ...byPr, judged_key: key, files: judged, user_id: engineerYes.user_id, source: "engineer_yes",
          workflow_run_id: run._id, ...givenOn(run), decision_id: engineerYes.decision_id, head_sha: args.head_sha, created_at: Date.now(),
        });
      }
    }

    // Two keys an approval binds to. The judged diff's: a Ship press, an engineer's pre-build yes and a card that asked
    // about the judged files cover those files while their diff is unchanged, never a mechanism. The whole diff's: a card
    // that read the change whole (a mechanism, no review to say, the run's own card) covers all of it while the whole
    // diff is unchanged, so a pure rebase carries it and any code change asks again. Unread, the head stands for it.
    // Whole keys are namespaced (`whole:`, `head:`) apart from judged-diff keys: when every changed file is judged the two
    // patch ids are equal, and a yes to the judged files must never read as a yes to the change whole.
    const wholeKey = args.whole_key ? `whole:${args.whole_key}` : `head:${args.head_sha}`;
    // A landing's approvals are its run's and its change's other runs' (lib/changeApprovalRows landingApprovals); a pull
    // request's, its number's, given on the change its run ships.
    const onPull = async (k: string): Promise<Doc<"change_approvals">[]> =>
      (await ctx.db.query("change_approvals").withIndex("by_pr_key", (q) => q.eq("repository", repository).eq("pr_number", args.pr_number).eq("judged_key", k)).collect())
        .filter((a) => !run || String(a.change_id ?? "") === String(run.change_id ?? ""));
    const keyed = async (k: string | undefined): Promise<Doc<"change_approvals">[]> => (k === undefined ? [] : landing ? await landingApprovals(ctx, run, k) : await onPull(k)).filter((a) => !a.revoked_at).sort((a, b) => b.created_at - a.created_at);
    // With no run behind the pull request, only codecast's own approval card counts (lib/automaticReviewHold.ts).
    const countable = async (rows: Doc<"change_approvals">[]) => (run ? rows : countedWithoutRun(ctx, repository, args.pr_number!, rows));
    const approvals = await countable(await keyed(key));
    const wholeRow = (await countable(await keyed(wholeKey))).find((a) => a.source === "card");
    const pressRow = approvals.find((a) => a.source === "ship_press");
    const yesRow = approvals.find((a) => a.source === "engineer_yes");
    const judgedCardRow = approvals.find((a) => a.source === "card");
    const refOf = async (a: Doc<"change_approvals">) => (a.decision_id ? ((await ctx.db.get(a.decision_id))?.short_id ?? "its card") : "its card");
    const card = wholeRow ? { who: await nameOf(ctx, wholeRow.user_id), ref: await refOf(wholeRow) } : null;
    const press = pressRow ? { who: await nameOf(ctx, pressRow.user_id) }
      : judgedCardRow ? { who: await nameOf(ctx, judgedCardRow.user_id), ref: await refOf(judgedCardRow) }
      : yesRow ? { who: await nameOf(ctx, yesRow.user_id), ref: `${await refOf(yesRow)} before the build` } : null;
    const rows = landing ? [] : await ctx.db.query("pull_requests").withIndex("by_repository_number", (q) => q.eq("repository", repository).eq("number", args.pr_number!)).collect();
    const pr = rows[0] ?? null;
    const before = landing ? run.landing.approval : pr?.approval;
    // A card codecast asked and then took back (or that is gone) asks nothing now: its key no longer stands, so the
    // question is asked again. A card someone answered keeps it.
    const heldCard: any = before?.card_id ? await ctx.db.get(before.card_id) : null;
    // While it waits, it stands only while someone it now asks is someone it first asked: else no one can answer it.
    const answerable = (c: any) => c.status !== "pending" || (c.asked_user_ids ?? []).some((id: any) => (c.approval?.asked ?? c.asked_user_ids ?? []).map(String).includes(String(id)));
    const cardKeyStands = !!before?.card_key && !!heldCard && heldCard.status !== "withdrawn" && answerable(heldCard);
    let beforeKey = cardKeyStands ? before!.card_key : undefined;
    if (heldCard && heldCard.status === "pending" && !cardKeyStands) await withdrawApprovalCard(ctx, heldCard._id, Date.now(), "No one it asks now was asked when it was posted, so no one can answer it; a new card asks.");
    // Who each question goes to: a person, never a role (lib/changeApprovalCards.ts).
    const to = await cardPeople(ctx, {
      teamId: pr?.team_id ?? run?.team_id, run, camAsked, area_owner: args.people?.area_owner,
      // With no run behind it the area's owner is asked: a commit's Requested-by line is an agent's word, not codecast's record.
      requested_by: run ? args.requested_by : undefined, author: { author_github_username: pr?.author_github_username, author_github_id: pr?.author_github_id, current_login: args.people?.author_login }, engineers, engineerYes,
      installer: installerOf(await ctx.db.get(gate.installation_row)),
    });
    const needs = { judged: to.judged.name, mechanism: to.mechanism.name, review: to.review.name, held: to.held.name };
    const role: any = run?.org_role_id ? await ctx.db.get(run.org_role_id) : null;
    const captainRevert = !!args.reverts && isReleaseCaptain(role);
    // With no run behind it, the automatic review's answer stands in for a run's, for the head it read alone. The hold
    // only grows: only a person's card clears it (changeApprovalRows clearHold).
    const { answer, newHold } = automaticOutcome(before, args.automatic, args.head_sha, !!run);
    const auto = !run ? answer : undefined;
    const held = before?.held ?? newHold;
    // A hold newly set takes back the card that asked without it: only a card posted while held may clear the hold.
    if (newHold && !before?.held && heldCard?.status === "pending") {
      await withdrawApprovalCard(ctx, heldCard._id, Date.now(), "The pull request is held now; a new card asks with the hold shown.");
      beforeKey = undefined;
    }
    const mechanism = run ? mechanismOf(run, args.head_sha) : auto && !auto.failed && typeof auto.mechanism === "boolean" ? auto.mechanism : null;
    // A reviewer records its answer only while its run is pending or running (orgLineMerge.recordReviewVerdictCore).
    const runState = !run ? (auto ? "ended" : false) : run.status === "pending" || run.status === "running" ? "live" : "ended";

    const facts: ApprovalFacts = barred ? { opted: true, barred } : args.unreadable !== undefined
      ? { opted: true, unreadable: args.unreadable, card, ...(held ? { held } : {}), needs }
      : {
          opted: true, judged, ...(captainRevert ? { captain_revert: true } : {}), run: runState, mechanism, card, press, needs,
          ...(auto ? { automatic: true } : {}), ...(auto?.failed ? { review_failed: auto.reason } : {}), ...(held ? { held } : {}),
        };
    const verdict = decide(facts)!;
    const now = Date.now();

    // A review that finished without a mechanism answer is asked again, once per head, while it can still answer.
    const askedReview = run && runState === "live" && mechanism === null && before?.review_asked !== args.head_sha
      && (await askReviewForMechanism(ctx, run, args.head_sha, name, runAttempt(run)));
    // The one card a person is asked, per judged diff and question; the one it replaces is taken back first.
    const reason: CardReason | null = cardReason(facts);
    // A card about the judged files binds to their diff; any other reads the change whole.
    const cardKey = reason === "judged" && key !== undefined ? key : wholeKey;
    const stale = (!!barred && !!beforeKey) || cardStale(beforeKey, { diffs: reason ? [cardKey] : [key, wholeKey].filter((k): k is string => !!k), reason, success: verdict.state === "success" });
    if (stale && before?.card_id) await withdrawApprovalCard(ctx, before.card_id, now, `${landing ? "The landing's" : "The pull request's"} judged diff or what it waits on changed; a new card asks if anything is needed.`);
    const posted = reason ? await postApprovalCard(ctx, {
      repository, ...byPr, head_sha: args.head_sha, key: cardKey, judged, reason, to: to[reason], run, pr,
      title: args.people?.title ?? pr?.title ?? "", before_key: beforeKey, now,
      // The automatic review's own words are what the card shows, its reason or why it gave none.
      ...(auto ? { words: `${auto.failed ? "The automatic review could not answer" : `The automatic review of this head (${auto.mechanism ? "a mechanism" : "not a mechanism"})`}: ${auto.reason}` } : {}),
      ...(held ? { held } : {}),
    }) : null;

    const record = {
      head_sha: args.head_sha, state: verdict.state, description: verdict.description,
      // Both keys as approvals bind to them: the run's own card stamps them (lib/changeApprovalRows approvalStampFor).
      ...(key !== undefined ? { judged_key: key, judged_files: judged, whole_key: wholeKey } : {}),
      ...(run ? { run_id: run._id } : {}),
      ...(typeof mechanism === "boolean" ? { mechanism } : {}),
      ...(captainRevert ? { captain_revert: true } : {}),
      ...(posted ? { card_key: posted.card_key, card_id: posted.card_id } : beforeKey && !stale ? { card_key: beforeKey, ...(before?.card_id ? { card_id: before.card_id } : {}) } : {}),
      ...(askedReview ? { review_asked: args.head_sha } : before?.review_asked ? { review_asked: before.review_asked } : {}),
      ...(before?.engineer_told ? { engineer_told: true } : {}),
      // An answer is stored only over its own head's claim (or nothing): an older head's late answer never
      // overwrites a newer head's record, though its hold still holds.
      ...(answer && (!before?.automatic || before.automatic.head_sha === args.head_sha) ? { automatic: answer } : before?.automatic ? { automatic: before.automatic } : {}),
      ...(held ? { held } : {}),
    };
    if (landing) await ctx.db.patch(run._id, { landing: { ...run.landing, approval: record } });
    for (const row of rows) await patchPullRequest(ctx, row._id, { approval: record });
    // A hold an older head's answer set reaches the pull request's head now, not at the next sweep.
    if (newHold && pr?.head_sha && pr.head_sha !== args.head_sha) await ctx.scheduler.runAfter(0, internal.changeApprovals.evaluate, { repository, pr_number: args.pr_number!, post: true });
    return { ...verdict, context };
  },
});

/** The person who installed codecast's app for the repository: a personal install's owner, else who installed it. */
const installerOf = (installation: any): Id<"users"> | undefined => installation?.scope_user_id ?? installation?.installed_by_user_id ?? undefined;

/** The status was worked out and could not be posted: the pull request (or the run's landing) says why. */
export const noteUnposted = internalMutation({
  args: { repository: v.string(), pr_number: v.optional(v.number()), run_id: v.optional(v.id("workflow_runs")), head_sha: v.string(), reason: v.string() },
  handler: async (ctx, args) => {
    if (args.run_id) {
      const run = await ctx.db.get(args.run_id);
      const a = run?.landing?.approval;
      if (run?.landing && a?.head_sha === args.head_sha) await ctx.db.patch(run._id, { landing: { ...run.landing, approval: { ...a, state: "unposted", description: args.reason } } });
      return;
    }
    if (args.pr_number === undefined) return;
    const rows = await ctx.db.query("pull_requests").withIndex("by_repository_number", (q) => q.eq("repository", args.repository).eq("number", args.pr_number!)).collect();
    for (const pr of rows) {
      if (pr.approval?.head_sha !== args.head_sha) continue;
      await patchPullRequest(ctx, pr._id, { approval: { ...pr.approval, state: "unposted", description: args.reason } });
    }
  },
});

// ── Merging as the app ──

/**
 * The one merge that answers to the rule: codecast works the status out again, posts it, and merges with its app's
 * installation token only when its own verdict and GitHub's `approval` status on `expected_head_sha` both say
 * success. Never a person's token, never a bypass. prCli.merge (`cast pr merge --as-app`) checks the caller first.
 */
export const mergeAsApp = internalAction({
  args: {
    repository: v.string(),
    pr_number: v.number(),
    expected_head_sha: v.string(),
    method: v.optional(v.union(v.literal("merge"), v.literal("squash"), v.literal("rebase"))),
    commit_title: v.optional(v.string()),
    commit_message: v.optional(v.string()),
    delete_branch: v.optional(v.boolean()),
    head_ref: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<{ merged: boolean; sha?: string; branch_deleted?: boolean; error?: string }> => {
    const repository = normalizeRepository(args.repository);
    const out: any = await evaluateCore(ctx, { repository, pr_number: args.pr_number, post: true });
    if (!out.opted) return { merged: false, error: `${repository} is not opted in to codecast's approval status, so codecast's app does not merge it` };
    if (!out.open) return { merged: false, error: `${repository}#${args.pr_number} is not open` };
    if (out.head_sha !== args.expected_head_sha) return { merged: false, error: `the head is ${out.head_sha.slice(0, 10)}, not ${args.expected_head_sha.slice(0, 10)}: look again before merging` };
    if (out.state !== "success") return { merged: false, error: `not approved: ${out.description}` };
    const latest = await shownStatus(repository, args.expected_head_sha, out.context, out.token);
    if (latest?.state !== "success") return { merged: false, error: `GitHub's ${out.context} status on ${args.expected_head_sha.slice(0, 10)} is ${latest?.state ?? "missing"}${out.reason ? ` (${out.reason})` : ""}` };
    // Codecast's rule is one of the repository's: its other required checks and reviews hold this merge too. GitHub works
    // the state out again after the status just posted, so an unknown one gets a few seconds.
    const pr = { repository, number: args.pr_number };
    let standing = await mergeStandingFor(ctx, pr, out.token, true);
    for (let i = 0; i < 4 && standing.merge_state === "UNKNOWN"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      standing = await mergeStandingFor(ctx, pr, out.token, true);
    }
    const refused = appMergeRefusal(pr, standing.merge_state);
    if (refused) return { merged: false, error: refused };
    const result = await mergeAsked(ctx, { repository, pr_number: args.pr_number, head_sha: args.expected_head_sha }, () => ctx.runAction(internal.githubApi.mergePullRequest, {
      repository, pr_number: args.pr_number, method: args.method ?? "squash", github_access_token: out.token,
      expected_head_sha: args.expected_head_sha, delete_branch: args.delete_branch, head_ref: args.head_ref,
      ...(args.commit_title !== undefined ? { commit_title: args.commit_title } : {}),
      ...(args.commit_message !== undefined ? { commit_message: args.commit_message } : {}),
    }));
    return { merged: !!result.merged, sha: result.sha, branch_deleted: result.branch_deleted, ...(result.error ? { error: result.error } : {}) };
  },
});

// ── A person's part ──

async function personFor(ctx: any, apiToken?: string): Promise<Id<"users">> {
  const userId = apiToken ? (await verifyApiToken(ctx, apiToken))?.userId : await getAuthUserId(ctx);
  if (!userId) throw new Error("Unauthorized");
  return userId as Id<"users">;
}

/**
 * The change a press is for (changes.md CH10): the one the person named; else the one open change of the session that is not
 * shipping; else one made for its next start. With several, or when none can be made (changes are not recorded yet, a
 * teammate's session), the press names none, as an older client's does, and only a run with no change takes it.
 */
async function changePressed(ctx: any, userId: Id<"users">, conv: Doc<"conversations">, repository: string, named: string | undefined, now: number): Promise<Id<"code_changes"> | undefined> {
  if (named) {
    const change = await requireChange(ctx, userId, named);
    if (!changeOpen(change)) throw changeRefusal("CONFLICT", `${change.short_id} ${change.landed_at ? "has landed" : "was dropped"}`);
    if (change.repository !== normalizeRepository(repository)) throw changeRefusal("CONFLICT", `${change.short_id} is in another repository`);
    if (await liveRunOfChange(ctx, change)) throw changeRefusal("CONFLICT", `${change.short_id} is already shipping`);
    return change._id;
  }
  const could: Doc<"code_changes">[] = [];
  for (const change of await changesOfSession(ctx, userId, conv._id, repository)) if (!(await liveRunOfChange(ctx, change))) could.push(change);
  if (could.length) return could.length === 1 ? could[0]!._id : undefined;
  try {
    return (await resolveChangeCore(ctx, userId, { source: "session", conversation_id: String(conv._id) }, now)).change_id as Id<"code_changes">;
  } catch (error) {
    if (!(error as any)?.data?.message) throw error;
    return undefined;
  }
}

/**
 * A person pressed Ship in codecast on a confirm that listed `files`, the session's judged files, beside the button.
 * The press waits for the run it asks for (lib/changeApprovalRows.claimPress) and is tied to the judged diff of the
 * first head that run pushes, when every judged path there is among these files. It names the change it was given on
 * (changePressed).
 */
export const recordPress = mutation({
  args: { conversation_id: v.id("conversations"), files: v.array(v.string()), change: v.optional(v.string()), agent_tab: v.optional(v.boolean()) },
  handler: async (ctx, args): Promise<Id<"change_approvals"> | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) throw new Error("Unauthorized");
    const user: any = await ctx.db.get(userId);
    if (!user || user.is_bot) throw new Error("Only a person's press approves");
    if (args.agent_tab) throw changeRefusal("FORBIDDEN", AGENT_TAB_REFUSED);
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx as any, userId, conversation as any))) throw new Error("Not found");
    const repository = repositoryKeyOfRemote((conversation as any).git_remote_url);
    if (!repository || !(await gateOf(ctx, repository))) return null;
    const now = Date.now();
    const change_id = await changePressed(ctx, userId, conversation as Doc<"conversations">, repository, args.change, now);
    return await ctx.db.insert("change_approvals", {
      repository: normalizeRepository(repository),
      ...(change_id ? { change_id } : {}),
      files: [...new Set(args.files)].slice(0, 500),
      user_id: userId,
      source: "ship_press",
      conversation_id: args.conversation_id,
      created_at: now,
    });
  },
});

/**
 * What Ship lists beside its button for a session's change: the judges file's entries as last read from main, and the
 * judged files the change touches with the sessions that wrote them (lib/changeApprovalRows changeJudgedFiles). Only
 * for someone who can see the session and is in the workspace the opted-in installation belongs to; null otherwise,
 * and when not opted in.
 */
export const shipList = query({
  args: { conversation_id: v.id("conversations") },
  handler: async (ctx, args): Promise<{ judges: string[]; files: Array<{ path: string; writers: string[] }> } | null> => {
    const userId = await getAuthUserId(ctx);
    if (!userId) return null;
    const conversation = await ctx.db.get(args.conversation_id);
    if (!conversation || !(await canAccessConversation(ctx as any, userId, conversation as any))) return null;
    const repository = repositoryKeyOfRemote(conversation.git_remote_url);
    const gate = repository ? await gateOf(ctx, repository) : null;
    if (!gate || !(await mayReadGate(ctx, userId, gate))) return null;
    return { judges: gate.judges ?? [], files: await changeJudgedFiles(ctx, conversation, gate) };
  },
});

/** An admin opts a repository in ("shadow", then "required") or out ("off"). */
export const setGate = mutation({
  args: {
    api_token: v.optional(v.string()),
    installation_id: v.number(),
    repository: v.string(),
    judges_path: v.optional(v.string()),
    mode: v.union(v.literal("shadow"), v.literal("required"), v.literal("off")),
  },
  handler: async (ctx, args) => {
    const userId = await personFor(ctx, args.api_token);
    const row = await ctx.db.query("github_app_installations").withIndex("by_installation_id", (q) => q.eq("installation_id", args.installation_id)).first();
    if (!row) throw new Error(`No installation ${args.installation_id}`);
    await requireInstallationRevoker(ctx, userId, row);
    const repository = normalizeRepository(args.repository);
    const others = (row.approval_gate ?? []).filter((g) => normalizeRepository(g.repository) !== repository);
    if (args.mode !== "off" && !args.judges_path?.trim()) throw new Error("Name the judges file on the default branch (judges_path)");
    const entry = args.mode === "off" ? [] : [{ repository, judges_path: args.judges_path!.trim(), mode: args.mode }];
    await ctx.db.patch(row._id, { approval_gate: [...others, ...entry], updated_at: Date.now() });
    if (args.mode !== "off") await ctx.scheduler.runAfter(0, internal.changeApprovals.evaluateOpen, { repository });
    return { repository, mode: args.mode };
  },
});

