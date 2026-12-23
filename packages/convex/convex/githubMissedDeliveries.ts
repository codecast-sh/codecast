// GitHub App deliveries that failed, found in GitHub's own record and sent again.
//
// GitHub keeps a delivery for 3 days and never retries one by itself. This
// runs here because the App's private key lives in this deployment. It counts
// by default and changes nothing. In order:
//   packages/convex/run.sh githubMissedDeliveries:run '{"since":"2026-12-22T15:50:00Z"}'
//   … '{"since":"…","mode":"one"}'                       sends one again and says whether its id was kept
//   … '{"since":"…","mode":"resend","proof":"<that id>"}' sends the rest again, oldest first, one a second
// A resend stops after `max`; run it again for the rest. What has arrived is
// in github_webhook_events by then and is not sent twice.
import { v } from "convex/values";
import { internalAction, internalQuery } from "./functions";
import { internal } from "./_generated/api";
import { isStoredAppEvent } from "./lib/githubAppEvents";

const PAGES_MAX = 100;
const RESEND_MAX = 250;

// Safe to arrive hours late. The rest are counted and left alone: a late
// check_run or workflow_run overwrites the newer state of the same check, and
// a late synchronize or edit does the same to a pull request.
// The kinds below leave newer facts alone where they are written, each with a
// test in githubWebhooks.late*.test.ts. One case is left: a pull request closed
// without merging and reopened since, whose close failed, is closed here again
// until its next close or reopen.
const SAFE_LATE = new Set([
  "push",
  "pull_request.opened",
  "pull_request.closed",
  "pull_request_review.submitted",
  "pull_request_review_comment.created",
  "issue_comment.created",
  "issues.opened",
]);

type Listed = { id: string; guid: string; delivered_at: string; status: string; status_code: number; event: string; action: string | null };
const kindOf = (d: Listed) => (d.action ? `${d.event}.${d.action}` : d.event);

/** The ids among `guids` that are not stored. */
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

export const run = internalAction({
  args: {
    since: v.string(),
    until: v.optional(v.string()),
    mode: v.optional(v.union(v.literal("count"), v.literal("one"), v.literal("resend"))),
    /** resend: the id `one` sent, which must be stored by now. */
    proof: v.optional(v.string()),
    /** Kinds to send again instead of the safe ones, as "event" or "event.action". */
    kinds: v.optional(v.array(v.string())),
    max: v.optional(v.number()),
    pace_ms: v.optional(v.number()),
    /** count: read deliveries of every outcome, to see how GitHub reports a timeout. */
    every_status: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<Record<string, unknown>> => {
    const mode = args.mode ?? "count";
    const since = Date.parse(args.since);
    const until = args.until ? Date.parse(args.until) : Date.now();
    if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("since and until are ISO times");
    if (args.every_status && mode !== "count") throw new Error("every_status only counts");
    if (mode === "resend") {
      if (!args.proof) throw new Error('resend needs proof: run mode "one" first and pass the id it returns');
      const missing: string[] = await ctx.runQuery(internal.githubMissedDeliveries.notStored, { guids: [args.proof] });
      if (missing.length) throw new Error(`${args.proof} is not stored, so a resend is not known to keep its id`);
    }

    const jwt: string = await ctx.runAction(internal.githubApp.generateAppJWT, {});
    const github = (path: string, method = "GET") => fetch(`https://api.github.com${path}`, {
      method,
      headers: { Authorization: `Bearer ${jwt}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" },
    });

    // Newest first, until the window's start.
    const missed = new Map<string, Listed>();
    const outcomes: Record<string, number> = {};
    let path: string | null = `/app/hook/deliveries?per_page=100${args.every_status ? "" : "&status=failure"}`;
    let pages = 0;
    let reached = until;
    while (path && pages < PAGES_MAX && reached >= since) {
      const res: Response = await github(path);
      if (!res.ok) throw new Error(`GitHub answered ${res.status} listing deliveries: ${(await res.text()).slice(0, 200)}`);
      // Delivery ids pass 2^53, so they are read as text.
      const page = JSON.parse((await res.text()).replace(/"id":\s*(\d+)/g, '"id":"$1"')) as Listed[];
      pages++;
      const inWindow = page.filter((d) => Date.parse(d.delivered_at) >= since && Date.parse(d.delivered_at) <= until);
      for (const d of inWindow) {
        const outcome = `${d.status_code} ${d.status}`;
        outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
      }
      const stored = inWindow.filter((d) => isStoredAppEvent(d.event));
      const missing = new Set<string>(await ctx.runQuery(internal.githubMissedDeliveries.notStored, { guids: stored.map((d) => d.guid) }));
      for (const d of stored) if (missing.has(d.guid)) missed.set(d.guid, d);
      if (page.length) reached = Date.parse(page[page.length - 1].delivered_at);
      const next: RegExpMatchArray | null = (res.headers.get("link") ?? "").match(/<https:\/\/api\.github\.com([^>]+)>;\s*rel="next"/);
      path = next ? next[1] : null;
    }

    const byKind: Record<string, number> = {};
    for (const d of missed.values()) byKind[kindOf(d)] = (byKind[kindOf(d)] ?? 0) + 1;
    const wanted = args.kinds ? new Set(args.kinds) : SAFE_LATE;
    const sendable = [...missed.values()]
      .filter((d) => wanted.has(kindOf(d)) || wanted.has(d.event))
      .sort((a, b) => Date.parse(a.delivered_at) - Date.parse(b.delivered_at));
    const report = {
      mode, pages, outcomes, missed: missed.size, by_kind: byKind, sendable: sendable.length,
      // False when the page limit came first: count a narrower window.
      whole_window: !path || reached < since,
      read_back_to: new Date(reached).toISOString(),
    };
    if (mode === "count") return report;

    const resend = async (d: Listed) => (await github(`/app/hook/deliveries/${d.id}/attempts`, "POST")).status;
    if (mode === "one") {
      const first = sendable[0];
      if (!first) return report;
      const status = await resend(first);
      let kept = false;
      for (let i = 0; i < 15 && status === 202 && !kept; i++) {
        await new Promise((done) => setTimeout(done, args.pace_ms ?? 2_000));
        kept = (await ctx.runQuery(internal.githubMissedDeliveries.notStored, { guids: [first.guid] })).length === 0;
      }
      return { ...report, sent: first.guid, kind: kindOf(first), github_status: status, id_kept: kept };
    }

    let accepted = 0;
    for (const d of sendable.slice(0, Math.min(args.max ?? RESEND_MAX, RESEND_MAX))) {
      const status = await resend(d);
      if (status !== 202) return { ...report, accepted, stopped_at: d.guid, github_status: status };
      accepted++;
      await new Promise((done) => setTimeout(done, args.pace_ms ?? 1_000));
    }
    return { ...report, accepted, left: sendable.length - accepted };
  },
});
