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
import { isStoredAppEvent } from "./lib/githubAppEvents";
import { normalizeRepository, prByNumber } from "./lib/gitRefs";
import { armedTriggers } from "./lib/triggerMatch";
import { tasksOnBranch } from "./lib/unlandedChange";

const PAGES_MAX = 100;
const SEND_MAX = 25;
const LISTED_MAX = 200;

// The kinds that can arrive late without undoing something newer, when `verdict`
// agrees. The rest are only counted: a late push, open, edit, review or check
// overwrites what followed it.
const SAFE_LATE = new Set(["pull_request.closed", "pull_request_review_comment.created"]);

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

type Verdict = { verdict: string; triggers: Id<"agent_tasks">[]; sessions: Id<"conversations">[]; waiting: Id<"tasks">[] };

/**
 * "send" when the delivery is still news here, else why not. What it tells may have been learned another way (a
 * backfill reads pull requests from GitHub), and telling it again would fire triggers and stamp landings a second time.
 * With "send" comes whom it reaches, each at most once: triggers armed on it, the session watching the pull request,
 * and tasks waiting on the merge. The most it can be, since a trigger's owner may not see the repository.
 */
export const verdict = internalQuery({
  args: { repository: v.string(), number: v.number(), comment_id: v.optional(v.number()), merged_at: v.optional(v.number()) },
  handler: async (ctx, args): Promise<Verdict> => {
    const skip = (why: string): Verdict => ({ verdict: why, triggers: [], sessions: [], waiting: [] });
    const pr = await prByNumber(ctx, args.repository, args.number);
    if (!pr) return skip("its pull request is not stored");
    const armed = async (eventType: string, action?: string): Promise<Id<"agent_tasks">[]> => {
      const rows: Doc<"agent_tasks">[] = await armedTriggers(ctx, "scheduled", eventType).collect();
      return rows.filter(({ event_filter: f }) => f && (!f.action || f.action === action) && (f.pr_number == null || f.pr_number === pr.number)
        && (!f.repository || normalizeRepository(f.repository) === normalizeRepository(pr.repository))).map((t) => t._id);
    };
    if (args.comment_id != null) {
      const stored = await ctx.db.query("review_comments").withIndex("by_github_comment_id", (q) => q.eq("github_comment_id", args.comment_id)).first();
      if (stored) return skip("already recorded");
      const watching = pr.state === "open" && pr.shepherd_enabled ? pr.shepherd_conversation_id : undefined;
      return { verdict: "send", triggers: await armed("pull_request_review_comment", "created"), sessions: watching ? [watching] : [], waiting: [] };
    }
    if (args.merged_at == null) return skip("closed without merging, and may be open again");
    if (pr.state !== "open") return skip("already recorded");
    // The merge is stamped on its tasks as landed when it arrives, which would replace a landing made since.
    const tasks: Id<"tasks">[] = [...(pr.task_ids ?? []), ...(await tasksOnBranch(ctx, pr.head_ref, pr.repository))];
    for (const id of tasks) if (((await ctx.db.get(id))?.landed?.at ?? 0) > args.merged_at) return skip("its task has landed again since");
    return { verdict: "send", triggers: [...(await armed("pull_request", "closed")), ...(await armed("pr_merged"))], sessions: [], waiting: pr.waiting_task_ids ?? [] };
  },
});

export const run = internalAction({
  args: {
    since: v.string(),
    until: v.optional(v.string()),
    /** How many to send again, oldest first; none by default. */
    send: v.optional(v.number()),
    /** Read deliveries of every outcome, to see how GitHub reports one that timed out. */
    every_status: v.optional(v.boolean()),
    poll_ms: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const since = Date.parse(args.since);
    const until = args.until ? Date.parse(args.until) : Date.now();
    const send = args.send ?? 0;
    if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("since and until are ISO times");
    if (!Number.isInteger(send) || send < 0 || send > SEND_MAX) throw new Error(`send is a whole number up to ${SEND_MAX}`);

    const jwt: string = await ctx.runAction(internal.githubApp.generateAppJWT, {});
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
    const outcomes: Record<string, number> = {};
    let path: string | null = `/app/hook/deliveries?per_page=100${args.every_status ? "" : "&status=failure"}`;
    let pages = 0;
    let reached = until;
    while (path && pages < PAGES_MAX && reached >= since) {
      const res: Response = await read(path);
      // Delivery ids pass 2^53, so they are read as text.
      const page = JSON.parse((await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')) as Listed[];
      pages++;
      const inWindow = page.filter((d) => Date.parse(d.delivered_at) >= since && Date.parse(d.delivered_at) <= until);
      for (const d of inWindow) {
        const outcome = `${d.status_code} ${d.status}`;
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
      const kept = inWindow.filter((d) => isStoredAppEvent(d.event));
      const gone = await missing(kept.map((d) => d.guid));
      for (const d of kept) if (gone.has(d.guid)) missed.set(d.guid, d);
      if (page.length) reached = Date.parse(page[page.length - 1].delivered_at);
      const next: RegExpMatchArray | null = (res.headers.get("link") ?? "").match(/<https:\/\/api\.github\.com([^>]+)>;\s*rel="next"/);
      path = next ? next[1] : null;
    }

    const byKind: Record<string, Record<string, number>> = {};
    for (const d of missed.values()) {
      const ages = (byKind[kindOf(d)] ??= {});
      ages[ageOf(d)] = (ages[ageOf(d)] ?? 0) + 1;
    }

    const judge = async (d: Listed): Promise<Verdict & { about: string }> => {
      const { payload } = (await (await read(`/app/hook/deliveries/${d.id}`)).json()).request;
      const pull = payload.pull_request;
      const repository: string = payload.repository.full_name;
      return {
        about: `${repository}#${pull.number}`,
        ...(await ctx.runQuery(internal.githubMissedDeliveries.verdict, {
          repository, number: pull.number,
          ...(payload.comment ? { comment_id: payload.comment.id } : {}),
          ...(pull.merged_at ? { merged_at: Date.parse(pull.merged_at) } : {}),
        })),
      };
    };
    const candidates = [...missed.values()].filter((d) => SAFE_LATE.has(kindOf(d))).sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at));
    const verdicts: Record<string, number> = {};
    const reach = { firings: 0, triggers: new Set<string>(), sessions: new Set<string>(), waiting: new Set<string>() };
    const list: string[] = [];
    const sent: string[] = [];
    let stopped: string | undefined;
    for (const d of candidates.slice(0, LISTED_MAX)) {
      if (send && sent.length === send) break;
      let judged: Verdict & { about: string };
      try { judged = await judge(d); } catch (error) {
        stopped = `${d.guid} could not be read: ${String(error).slice(0, 300)}`;
        break;
      }
      const { about, verdict } = judged;
      const key = `${kindOf(d)}: ${verdict}`;
      verdicts[key] = (verdicts[key] ?? 0) + 1;
      reach.firings += judged.triggers.length;
      for (const who of ["triggers", "sessions", "waiting"] as const) for (const id of judged[who]) reach[who].add(id);
      if (!send) list.push(`${d.delivered_at} ${about} ${key}`);
      if (!send || verdict !== "send") continue;
      const { status } = await github(`/app/hook/deliveries/${d.id}/attempts`, "POST");
      let stored = false;
      for (let i = 0; i < 15 && status === 202 && !stored; i++) {
        await new Promise((done) => setTimeout(done, args.poll_ms ?? 2_000));
        stored = (await missing([d.guid])).size === 0;
      }
      if (!stored) {
        stopped = `${d.guid} (${about}): GitHub answered ${status}${status === 202 ? ", but it was not stored" : ""}`;
        break;
      }
      sent.push(`${d.guid} ${about} ${kindOf(d)}`);
    }
    return {
      pages, outcomes, missed: missed.size, by_kind: byKind, candidates: candidates.length, verdicts,
      at_most: { trigger_firings: reach.firings, triggers: reach.triggers.size, sessions_woken: reach.sessions.size, waiting_tasks_settled: reach.waiting.size },
      // False when the page limit came first: count a narrower window.
      whole_window: !path || reached < since,
      read_back_to: new Date(reached).toISOString(),
      ...(send ? { sent } : { list }),
      ...(stopped ? { stopped } : {}),
    };
  },
});
