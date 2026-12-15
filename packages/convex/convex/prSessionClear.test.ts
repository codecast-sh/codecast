import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { setClearSessionsOnPrFor } from "./prSessionClear";

setDefaultTimeout(60_000);

// Opt-in: a session leaves the inbox when its pull request merges (or closes
// unmerged, under the second option). Synthetic data only.

const NOW = Date.now();
const REPO = "acme/app";
const MERGED_AT = NOW - 60_000;
const refs = () => (internal as any).prSessionClear;

type Mode = "merged" | "merged_or_closed";

async function world(mode: Mode | null = "merged") {
  const t = convexTest({ schema, modules: allModules });
  const ids = await t.run(async (ctx) => {
    const ana = await ctx.db.insert("users", { name: "Ana", ...(mode ? { clear_sessions_on_pr: mode } : {}) } as any);
    const bo = await ctx.db.insert("users", { name: "Bo", clear_sessions_on_pr: "merged_or_closed" } as any);
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { team_id: team, user_id: ana, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { team_id: team, user_id: bo, role: "member", joined_at: 1 } as any);
    const pr = await ctx.db.insert("pull_requests", {
      team_id: team, github_pr_id: 555, repository: REPO, number: 12, title: "Fix checkout", body: "", state: "open",
      author_github_username: "ana", linked_session_ids: [], created_at: 1, updated_at: 1,
    } as any);
    return { ana, bo, team, pr };
  });
  let n = 0;
  /** A finished session: it pinned done at its last message, as one that shipped does. */
  const session = (owner: any, extra: Record<string, unknown> = {}) => t.run(async (ctx) => ctx.db.insert("conversations", {
    user_id: owner, team_id: ids.team, agent_type: "claude_code", started_at: NOW - 100_000, updated_at: NOW - 50_000, status: "active",
    short_id: `jx7s${++n}`, session_id: `s-${n}`, title: `Session ${n}`, message_count: 4, is_private: true,
    thread_state: "Shipped", thread_state_status: "done", thread_state_at: NOW - 40_000, thread_state_msg_count: 4, ...extra,
  } as any));
  const link = (conv: any, tier: "observed" | "committed" = "committed") => t.run(async (ctx) => {
    // The array is the link's one home: rewriting it (a webhook does) would drop a row it does not name.
    const pr = (await ctx.db.get(ids.pr))!;
    await ctx.db.patch(ids.pr, { linked_session_ids: [...pr.linked_session_ids, conv] });
    await ctx.db.insert("pull_request_sessions", { pull_request_id: ids.pr, conversation_id: conv, tier, pr_number: 12, team_id: ids.team } as any);
  });
  const end = (state: "merged" | "closed", at = MERGED_AT) => t.run(async (ctx) => {
    await ctx.db.patch(ids.pr, state === "merged" ? { state, merged_at: at, closed_at: at } : { state, closed_at: at });
  });
  const clear = () => t.mutation(refs().clearForClosedPr, { pr: ids.pr }) as Promise<{ cleared: number }>;
  const row = (id: any) => t.run(async (ctx) => ctx.db.get(id)) as Promise<any>;
  const hidden = async (id: any) => !!(await row(id)).inbox_dismissed_at;
  return { t, ids, session, link, end, clear, row, hidden };
}

describe("clear sessions when their pull request ends", () => {
  test("off by default: a merge dismisses nothing", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a merge dismisses the owner's committed session the way a manual dismiss does", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const after = await w.row(s);
    expect(after.inbox_dismissed_at).toBeGreaterThan(0);
    // The hide transition ran: a dismiss retires the agent, undo clears both stamps (dispatch's restore).
    expect(after.inbox_killed_at).toBeGreaterThan(0);
    expect(after.status).toBe("completed");
  });

  test("an observed link is left alone, a committed one is cleared", async () => {
    const w = await world();
    const watcher = await w.session(w.ids.ana);
    const author = await w.session(w.ids.ana);
    await w.link(watcher, "observed");
    await w.link(author, "committed");
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(watcher)).toBe(false);
    expect(await w.hidden(author)).toBe(true);
  });

  test("only the owner's own sessions: a teammate's session on the same PR stays, whatever the owner chose", async () => {
    const w = await world("merged");
    const mine = await w.session(w.ids.ana);
    const theirs = await w.session(w.ids.bo);
    await w.link(mine);
    await w.link(theirs);
    await w.end("merged");
    await w.clear();
    expect(await w.hidden(mine)).toBe(true);
    // Bo opted in too, so Bo's own session clears; Ana's setting never reaches it.
    expect(await w.hidden(theirs)).toBe(true);

    const w2 = await world("merged");
    await w2.t.run(async (ctx) => ctx.db.patch(w2.ids.bo, { clear_sessions_on_pr: undefined }));
    const mine2 = await w2.session(w2.ids.ana);
    const theirs2 = await w2.session(w2.ids.bo);
    await w2.link(mine2);
    await w2.link(theirs2);
    await w2.end("merged");
    expect(await w2.clear()).toEqual({ cleared: 1 });
    expect(await w2.hidden(mine2)).toBe(true);
    expect(await w2.hidden(theirs2)).toBe(false);
  });

  test("a session still running, asking the person, pinned or parked on a wake is left alone", async () => {
    const w = await world();
    const asking = await w.session(w.ids.ana, { thread_state_status: undefined, thread_state: undefined });
    const pinned = await w.session(w.ids.ana, { inbox_pinned_at: NOW - 1000 });
    const snoozed = await w.session(w.ids.ana, { inbox_snoozed_until: NOW + 86_400_000 });
    const working = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("managed_sessions", { session_id: "s-run", conversation_id: working, user_id: w.ids.ana, pid: 1, started_at: NOW - 100_000, last_heartbeat: NOW, agent_status: "working", agent_status_updated_at: NOW } as any);
    });
    const finished = await w.session(w.ids.ana);
    for (const s of [asking, pinned, snoozed, working, finished]) await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    for (const s of [asking, pinned, snoozed, working]) expect(await w.hidden(s)).toBe(false);
    expect(await w.hidden(finished)).toBe(true);
  });

  test("a closed, unmerged pull request clears only under the second option", async () => {
    const merged = await world("merged");
    const a = await merged.session(merged.ids.ana);
    await merged.link(a);
    await merged.end("closed");
    expect(await merged.clear()).toEqual({ cleared: 0 });
    expect(await merged.hidden(a)).toBe(false);

    const both = await world("merged_or_closed");
    const b = await both.session(both.ids.ana);
    await both.link(b);
    await both.end("closed");
    expect(await both.clear()).toEqual({ cleared: 1 });
    expect(await both.hidden(b)).toBe(true);
  });

  test("a pull request that is still open clears nothing", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a nested subagent comes down with its lead, through the usual cascade", async () => {
    const w = await world();
    const lead = await w.session(w.ids.ana);
    // A subagent that stopped long ago: one still producing keeps its lead running, and the lead is left alone.
    const child = await w.session(w.ids.ana, { parent_conversation_id: lead, is_subagent: true, updated_at: NOW - 3_600_000 });
    await w.link(lead);
    await w.link(child);
    await w.end("merged");
    await w.clear();
    expect(await w.hidden(lead)).toBe(true);
    expect(await w.hidden(child)).toBe(true);
  });

  test("a team session is cleared for its owner alone, on the owner's own triage row", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.t.run(async (ctx) => {
      await ctx.db.insert("session_team_owners", { conversation_id: s, team_id: w.ids.team, added_by: w.ids.ana, added_at: 1 } as any);
      await ctx.db.patch(s, { team_owner_team_id: w.ids.team } as any);
    });
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    expect(await w.hidden(s)).toBe(false);
    const triage = await w.t.run(async (ctx) => ctx.db.query("session_viewer_triage").collect());
    expect(triage.map((r: any) => [String(r.user_id), String(r.conversation_id)])).toEqual([[String(w.ids.ana), String(s)]]);
    expect(triage[0].inbox_dismissed_at).toBeGreaterThan(0);
  });

  test("a second run changes nothing, and a person's undo is not undone by a redelivered close", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    expect(await w.clear()).toEqual({ cleared: 1 });
    const first = await w.row(s);
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.row(s)).toEqual(first);

    // The person restores it (dispatch's restore clears both stamps), then GitHub redelivers the close.
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: undefined, inbox_killed_at: undefined }));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a pull request reopened and merged again is judged again", async () => {
    const w = await world();
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("closed", NOW - 120_000);
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.ana, { clear_sessions_on_pr: "merged" }));
    expect(await w.clear()).toEqual({ cleared: 0 });
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.pr, { state: "open" }));
    await w.end("merged", NOW - 30_000);
    expect(await w.clear()).toEqual({ cleared: 1 });
  });

  test("a person turning the setting on after the end does not clear what already ended", async () => {
    const w = await world(null);
    const s = await w.session(w.ids.ana);
    await w.link(s);
    await w.end("merged");
    await w.clear();
    await w.t.run(async (ctx) => ctx.db.patch(w.ids.ana, { clear_sessions_on_pr: "merged" }));
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });
});

describe("the close webhook asks for the clear", () => {
  async function deliver(w: Awaited<ReturnType<typeof world>>, merged: boolean, deliveryId: string) {
    const event = await w.t.run(async (ctx) => ctx.db.insert("github_webhook_events", {
      delivery_id: deliveryId, event_type: "pull_request", action: "closed", processed: false, created_at: NOW,
      payload: JSON.stringify({
        repository: { full_name: REPO }, sender: { login: "ana" },
        pull_request: { id: 555, number: 12, merged, merged_at: merged ? new Date(MERGED_AT).toISOString() : null, closed_at: new Date(MERGED_AT).toISOString() },
      }),
    } as any));
    return w.t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: event });
  }
  const jobs = (w: Awaited<ReturnType<typeof world>>) => w.t.run(async (ctx) =>
    (await ctx.db.system.query("_scheduled_functions").collect()).filter((j: any) => String(j.name).includes("prSessionClear")));

  test("a merge and a close each schedule it, and running the redelivered job changes nothing more", async () => {
    const w = await world("merged_or_closed");
    const s = await w.session(w.ids.ana);
    await w.link(s);
    expect(await deliver(w, true, "d-1")).toEqual({ success: true });
    expect(await jobs(w)).toHaveLength(1);
    // The job is scheduled, not run inline: run it as the scheduler would.
    expect(await w.clear()).toEqual({ cleared: 1 });
    // The redelivery: same close again, a person's restore in between.
    await w.t.run(async (ctx) => ctx.db.patch(s, { inbox_dismissed_at: undefined, inbox_killed_at: undefined }));
    expect(await deliver(w, true, "d-2")).toEqual({ success: true });
    expect(await w.clear()).toEqual({ cleared: 0 });
    expect(await w.hidden(s)).toBe(false);
  });

  test("a close without a merge schedules it too", async () => {
    const w = await world("merged_or_closed");
    expect(await deliver(w, false, "d-3")).toEqual({ success: true });
    expect(await jobs(w)).toHaveLength(1);
  });
});

describe("setting it", () => {
  test("writes a known mode, clears on null, refuses anything else", async () => {
    const w = await world(null);
    const mode = async () => (await w.row(w.ids.ana)).clear_sessions_on_pr;
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged"));
    expect(await mode()).toBe("merged");
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "merged_or_closed"));
    expect(await mode()).toBe("merged_or_closed");
    await w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, null));
    expect(await mode()).toBeUndefined();
    await expect(w.t.run((ctx) => setClearSessionsOnPrFor(ctx, w.ids.ana, "closed" as any))).rejects.toThrow();
  });

  test("the store's action reaches it through dispatch, for the caller's own row only", async () => {
    const w = await world(null);
    const as = (user: any) => w.t.withIdentity({ subject: `${user}|session` });
    await as(w.ids.ana).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: ["merged_or_closed"] });
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr).toBe("merged_or_closed");
    expect((await w.row(w.ids.bo)).clear_sessions_on_pr).toBe("merged_or_closed");
    await as(w.ids.ana).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: [null] });
    expect((await w.row(w.ids.ana)).clear_sessions_on_pr).toBeUndefined();
    await w.t.run((ctx) => ctx.db.patch(w.ids.bo, { clear_sessions_on_pr: "merged" }));
    await as(w.ids.ana).mutation(api.dispatch.dispatch, { action: "setClearSessionsOnPr", args: ["merged"] });
    expect((await w.row(w.ids.bo)).clear_sessions_on_pr).toBe("merged");
  });
});
