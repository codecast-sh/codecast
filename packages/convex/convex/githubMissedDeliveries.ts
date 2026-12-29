// GitHub App deliveries that failed, found in GitHub's own record and sent again.
//
// GitHub keeps a delivery for 3 days and never retries one by itself. This
// runs here because the App's private key lives in this deployment. It counts
// and lists by default and changes nothing:
//   packages/convex/run.sh githubMissedDeliveries:run '{"since":"2026-12-22T15:50:00Z"}'
//   … '{"since":"…","send":5}'   sends the 5 oldest again
// It sends one at a time, waits until that one is stored, and stops at the first that is not.
import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { isStoredAppEvent } from "./lib/githubAppEvents";
import { generateAppJWT } from "./lib/githubAppToken";
import { wasDeletedOnGithub } from "./lib/githubDeletedComments";
import { openedPullNow } from "./lib/openedPull";
import { outsideMergeRun } from "./deployCarries";
import { linkableSessionsOnBranch, normalizeRepository, prByNumber, resolveTaskLinksFromText } from "./lib/gitRefs";
import { optedOwnersOf, readOpted, SETTLE_WINDOW_MS } from "./lib/prClearSettle";
import { resolveActorUserIdForTeam } from "./pull_requests";
import { resolveTeamForRepository } from "./lib/repoTeam";
import { armedTriggers } from "./lib/triggerMatch";
import { tasksOnBranch } from "./lib/unlandedChange";

const PAGES_MAX = 100;
const SEND_MAX = 25;
const LISTED_MAX = 200;
/** Judging stops here, inside the 10 minutes an action may run; the report says how many were left. */
const JUDGE_MS = 6 * 60_000;
const AT_ONCE = 10;

// The kinds that can arrive late without undoing something newer, when `verdict`
// agrees. The rest are only counted: a late push, edit, review or check
// overwrites what followed it. A late `opened` is stored as GitHub has the pull
// request now (openedPullNow in lib/openedPull.ts).
const SAFE_LATE = new Set(["pull_request.opened", "pull_request.closed", "pull_request_review_comment.created"]);

type Listed = { id: string; guid: string; delivered_at: string; status: string; status_code: number; event: string; action: string | null };
const kindOf = (d: Listed) => (d.action ? `${d.event}.${d.action}` : d.event);
const ageOf = (d: Listed) => ["under 24h", "24h to 48h"][Math.floor((Date.now() - Date.parse(d.delivered_at)) / 86_400_000)] ?? "over 48h";

/** The ids among `guids` that are not stored. A stored id is kept 7 days, longer than GitHub keeps the delivery. */
export const notStored = internalQuery({
  args: { guids: v.array(v.string()) },
  handler: async (ctx, args): Promise<string[]> => {
    const missing: string[] = [];
    for (const guid of args.guids) {
      const row = await ctx.db.query("github_webhook_events").withIndex("by_delivery_id", (q) => q.eq("delivery_id", guid)).first();
      if (!row) missing.push(guid);
    }
    return missing;
  },
});

/** Whom a resend reaches, by what happens to them. Ids, so one reached twice counts once. */
type Reach = Record<string, string[]>;
type Verdict = { verdict: string; reach: Reach };

/** Whom a merge reaches besides triggers: pullRequestEnded, step by step. `sessions` are those that may have made it. */
async function mergeReach(ctx: QueryCtx, pr: Pick<Doc<"pull_requests">, "repository" | "number"> & Partial<Doc<"pull_requests">>, sessions: Doc<"conversations">[], mergedAt = Date.now()): Promise<Reach> {
  const now = Date.now();
  const reach: Reach = { waiting_tasks_settled: (pr.waiting_task_ids ?? []).map(String), sessions_closed: [], tasks_closed: [] };
  // clearForClosedPr: people who asked for it have their finished sessions closed.
  const opted = await readOpted(ctx);
  if (now - mergedAt <= SETTLE_WINDOW_MS && (opted.ids.length || opted.overflow)) {
    for (const session of sessions) if ((await optedOwnersOf(ctx, session, opted))?.length !== 0) reach.sessions_closed.push(String(session._id));
  }
  // recordOutsideMergeOnPr: a run that stopped or waits on a card ends, and the session that heard it stop is told.
  const ended = await outsideMergeRun(ctx, { ...pr, state: "merged", merge_commit_sha: pr.merge_commit_sha ?? "unknown" } as Doc<"pull_requests">, now);
  if (ended) reach.sessions_told_a_run_ended = [String(ended._id)];
  if (ended?.gate_decision_id && ended.status === "paused") reach.cards_withdrawn = [String(ended.gate_decision_id)];
  // recordLanded and releaseHeld: a task approved and waiting to land closes.
  for (const id of new Set<Id<"tasks">>([...(pr.task_ids ?? []), ...(await tasksOnBranch(ctx, pr.head_ref, pr.repository))])) {
    const task = await ctx.db.get(id);
    if (task?.status === "in_review" && task.review_verdict?.waits) reach.tasks_closed.push(String(id));
  }
  // noticeCaptainRevertMerged.
  if (pr.approval?.captain_revert && !pr.approval.engineer_told && pr._id) reach.engineers_notified = [String(pr._id)];
  return reach;
}

/**
 * "send" when the delivery is still news here, else why not. What it tells may have been learned another way (a
 * backfill reads pull requests from GitHub), and telling it again would fire triggers a second time. With "send" comes
 * whom it reaches, each at most once. Each list is the most it can be: a trigger's owner may not see the repository, a
 * session may not be finished enough to close. An `opened` counts what its merge would reach too, since GitHub may say
 * it has merged by now. Not counted: a line in the team's feed, and a session known only by a commit GitHub has yet to list.
 */
export const verdict = internalQuery({
  args: { repository: v.string(), number: v.number(), opened: v.optional(v.object({ head_ref: v.string(), title: v.string(), body: v.string(), author: v.string(), author_id: v.optional(v.string()) })), comment_id: v.optional(v.number()), merged_at: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Verdict> => {
    const skip = (why: string): Verdict => ({ verdict: why, reach: {} });
    const pr = await prByNumber(ctx, args.repository, args.number);
    if (args.opened && pr) return skip("already recorded");
    const armed = async (eventType: string, action?: string): Promise<string[]> => {
      const rows: Doc<"agent_tasks">[] = await armedTriggers(ctx, "scheduled", eventType).collect();
      return rows.filter(({ event_filter: f }) => f && (!f.action || f.action === action) && (f.pr_number == null || f.pr_number === args.number)
        && (!f.repository || normalizeRepository(f.repository) === normalizeRepository(args.repository))).map((t) => String(t._id));
    };
    if (args.opened) {
      const { head_ref, title, body, author, author_id } = args.opened;
      const teamId = await resolveTeamForRepository(ctx, args.repository);
      if (!teamId) return skip("its repository has no team");
      const scope = { userId: await resolveActorUserIdForTeam(ctx, teamId, author, author_id), teamId };
      const sessions = await linkableSessionsOnBranch(ctx, head_ref, scope, 50);
      const { task_ids } = await resolveTaskLinksFromText(ctx, scope, title, body, head_ref);
      return {
        verdict: "send",
        reach: {
          ...(await mergeReach(ctx, { repository: normalizeRepository(args.repository), number: args.number, head_ref, task_ids }, sessions)),
          triggers_fired: [...(await armed("pull_request", "opened")), ...(await armed("pr_opened")), ...(await armed("pr_merged")), ...(await armed("pr_closed"))],
          // postPRCommentIfNeeded: a public comment on GitHub, under the session owner's name.
          github_comments_posted: sessions.length ? [`${args.repository}#${args.number}`] : [],
        },
      };
    }
    if (!pr) return skip("its pull request is not stored");
    if (args.comment_id != null) {
      const stored = await ctx.db.query("review_comments").withIndex("by_github_comment_id", (q) => q.eq("github_comment_id", args.comment_id)).first();
      if (stored) return skip("already recorded");
      if (await wasDeletedOnGithub(ctx, args.comment_id)) return skip("deleted since");
      const watching = pr.state === "open" && pr.shepherd_enabled ? pr.shepherd_conversation_id : undefined;
      return { verdict: "send", reach: { triggers_fired: await armed("pull_request_review_comment", "created"), sessions_woken: watching ? [String(watching)] : [] } };
    }
    if (args.merged_at == null) return skip("closed without merging, and may be open again");
    if (pr.state !== "open") return skip("already recorded");

    const links = await ctx.db.query("pull_request_sessions").withIndex("by_pull_request", (q) => q.eq("pull_request_id", pr._id)).collect();
    const committed = await Promise.all(links.filter((l) => l.tier === "committed").map((l) => ctx.db.get(l.conversation_id)));
    const reach = await mergeReach(ctx, pr, committed.filter((c) => !!c), args.merged_at);
    return { verdict: "send", reach: { triggers_fired: [...(await armed("pull_request", "closed")), ...(await armed("pr_merged"))], ...reach } };
  },
});

export const run = internalAction({
  args: {
    since: v.string(),
    until: v.optional(v.string()),
    /** The `older` of a report that did not reach the window's start: read on from there. */
    from: v.optional(v.string()),
    /** Pages to read, of a hundred deliveries each. */
    pages: v.optional(v.number()),
    /** How many to send again, oldest first; none by default. */
    send: v.optional(v.number()),
    /** Read deliveries of every outcome, to see how GitHub reports one that timed out. */
    every_status: v.optional(v.boolean()),
    poll_ms: v.optional(v.number()),
    judge_ms: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const since = Date.parse(args.since);
    const until = args.until ? Date.parse(args.until) : Date.now();
    const send = args.send ?? 0;
    if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("since and until are ISO times");
    if (!Number.isInteger(send) || send < 0 || send > SEND_MAX) throw new Error(`send is a whole number up to ${SEND_MAX}`);

    const jwt: string = await generateAppJWT();
    const github = (path: string, method = "GET") => fetch(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });
    const read = async (path: string): Promise<Response> => {
      const res = await github(path);
      if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${path.split("?")[0]}: ${(await res.text()).slice(0, 200)}`);
      return res;
    };
    const missing = async (guids: string[]): Promise<Set<string>> => new Set(await ctx.runQuery(internal.githubMissedDeliveries.notStored, { guids }));

    // Newest first, until the window's start.
    const missed = new Map<string, Listed>();
    // The route acts on these without storing them, so whether one arrived another time cannot be read here.
    const installation = new Map<string, string>();
    const outcomes: Record<string, number> = {};
    let path: string | null = `/app/hook/deliveries?per_page=100${args.every_status ? "" : "&status=failure"}${args.from ? `&cursor=${encodeURIComponent(args.from)}` : ""}`;
    const pagesMax = Math.min(args.pages ?? PAGES_MAX, PAGES_MAX);
    let pages = 0;
    let reached = until;
    while (path && pages < pagesMax && reached >= since) {
      const res: Response = await read(path);
      // Delivery ids pass 2^53, so they are read as text.
      const page = JSON.parse((await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')) as Listed[];
      pages++;
      const inWindow = page.filter((d) => Date.parse(d.delivered_at) >= since && Date.parse(d.delivered_at) <= until);
      for (const d of inWindow) {
        const outcome = `${d.status_code} ${d.status}`;
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
        if (d.event.startsWith("installation") && !(d.status_code >= 200 && d.status_code < 400)) installation.set(d.guid, kindOf(d));
      }
      const kept = inWindow.filter((d) => isStoredAppEvent(d.event));
      const gone = await missing(kept.map((d) => d.guid));
      for (const d of kept) if (gone.has(d.guid)) missed.set(d.guid, d);
      if (page.length) reached = Date.parse(page[page.length - 1].delivered_at);
      const next: RegExpMatchArray | null = (res.headers.get("link") ?? "").match(/<https:\/\/api\.github\.com([^>]+)>;\s*rel="next"/);
      path = next ? next[1] : null;
    }

    const uncheckable: Record<string, number> = {};
    for (const kind of installation.values()) uncheckable[kind] = (uncheckable[kind] ?? 0) + 1;
    const byKind: Record<string, Record<string, number>> = {};
    for (const d of missed.values()) {
      const ages = (byKind[kindOf(d)] ??= {});
      ages[ageOf(d)] = (ages[ageOf(d)] ?? 0) + 1;
    }

    const judge = async (d: Listed): Promise<Verdict & { about: string; error?: string }> => {
      try {
        const { payload } = (await (await read(`/app/hook/deliveries/${d.id}`)).json()).request;
        const pull = payload.pull_request;
        const repository: string = payload.repository.full_name;
        const opened = kindOf(d) === "pull_request.opened" ? await openedPullNow(ctx, normalizeRepository(repository), pull) : null;
        return {
          about: `${repository}#${pull.number}`,
          ...(await ctx.runQuery(internal.githubMissedDeliveries.verdict, {
            repository, number: pull.number,
            ...(opened ? { opened: { head_ref: opened.head_ref ?? pull.head.ref, title: opened.title, body: opened.body, author: opened.author_login ?? "unknown", author_id: opened.author_github_id } } : {}),
            ...(payload.comment ? { comment_id: payload.comment.id } : {}),
            ...(pull.merged_at ? { merged_at: Date.parse(pull.merged_at) } : {}),
          })),
        };
      } catch (error) {
        return { about: d.guid, verdict: "could not be read", reach: {}, error: String(error).slice(0, 300) };
      }
    };
    /** Send one again and wait until it is stored; else why not. */
    const resend = async (d: Listed, about: string): Promise<string | undefined> => {
      const { status } = await github(`/app/hook/deliveries/${d.id}/attempts`, "POST");
      for (let i = 0; i < 15 && status === 202; i++) {
        await new Promise((done) => setTimeout(done, args.poll_ms ?? 2_000));
        if ((await missing([d.guid])).size === 0) return undefined;
      }
      return `${d.guid} (${about}): GitHub answered ${status}${status === 202 ? ", but it was not stored" : ""}`;
    };
    const candidates = [...missed.values()].filter((d) => SAFE_LATE.has(kindOf(d))).sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at));
    const verdicts: Record<string, number> = {};
    const reachedBy: Record<string, Set<string>> = {};
    const list: string[] = [];
    const sent: string[] = [];
    let judged = 0;
    let firings = 0;
    let stopped: string | undefined;
    const end = Date.now() + (args.judge_ms ?? JUDGE_MS);
    while (judged < candidates.length && Date.now() < end && !stopped && !(send && sent.length === send)) {
      const batch = candidates.slice(judged, judged + AT_ONCE);
      const answers = await Promise.all(batch.map(judge));
      for (const [i, d] of batch.entries()) {
        if (send && (sent.length === send || Date.now() >= end)) break;
        judged++;
        let answer = answers[i];
        // Sending one can settle the next, so it is judged again as it goes.
        if (send && answer.verdict === "send") answer = await judge(d);
        const key = `${kindOf(d)}: ${answer.verdict}`;
        verdicts[key] = (verdicts[key] ?? 0) + 1;
        firings += answer.reach.triggers_fired?.length ?? 0;
        for (const [who, ids] of Object.entries(answer.reach)) for (const id of ids) (reachedBy[who] ??= new Set()).add(id);
        if (!send) list.push(`${d.delivered_at} ${answer.about} ${key}${answer.error ? ` (${answer.error})` : ""}`);
        else if (answer.error) stopped = `${d.guid} could not be read: ${answer.error}`;
        else if (answer.verdict === "send") {
          stopped = await resend(d, answer.about);
          if (!stopped) sent.push(`${d.guid} ${answer.about} ${kindOf(d)}`);
        }
        if (stopped) break;
      }
    }
    const whole = !path || reached < since;
    return {
      pages, outcomes, missed: missed.size, by_kind: byKind, installation_not_checkable: uncheckable,
      candidates: candidates.length, not_judged: candidates.length - judged, verdicts,
      at_most: { trigger_firings: firings, ...Object.fromEntries(Object.entries(reachedBy).map(([who, ids]) => [who, ids.size])) },
      // Not whole when the page limit came first: the rest of the window is read by a run `from` the older cursor.
      whole_window: whole,
      ...(whole ? {} : { older: new URL(path!, "https://api.github.com").searchParams.get("cursor") }),
      read_back_to: new Date(reached).toISOString(),
      ...(send ? { sent } : { list: list.slice(0, LISTED_MAX) }),
      ...(stopped ? { stopped } : {}),
    };
  },
});
