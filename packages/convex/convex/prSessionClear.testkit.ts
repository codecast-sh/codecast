import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";
import { performSetThreadState } from "./lib/threadStateWrite";
import { formatScheduledTask } from "@codecast/shared/contracts";
import { prWakePrompt } from "./lib/waitingOn";
import { insertEnqueuedPendingMessage } from "./pendingMessageWrites";

// Shared world for the prSessionClear tests: synthetic data only. A name with two
// dots keeps the Convex bundler from deploying it.

export const NOW = Date.now();
export const REPO = "acme/app";
export const MERGED_AT = NOW - 60_000;
export const refs = () => (internal as any).prSessionClear;
export const DAY = 86_400_000;

export type Mode = "merged" | "merged_or_closed";

/** A settled session nobody classified: no done pin, no settle verdict. */
export const BARE = { thread_state_status: undefined, thread_state: undefined, thread_state_msg_count: undefined };

export async function world(mode: Mode | null = "merged") {
  const t = convexTest({ schema, modules: allModules });
  const ids = await t.run(async (ctx) => {
    // Both turned the setting on an hour before the pull request ends (clear_sessions_on_pr_at).
    const on = NOW - 3_600_000;
    const ana = await ctx.db.insert("users", { name: "Ana", ...(mode ? { clear_sessions_on_pr: mode, clear_sessions_on_pr_at: on } : {}) } as any);
    const bo = await ctx.db.insert("users", { name: "Bo", clear_sessions_on_pr: "merged_or_closed", clear_sessions_on_pr_at: on } as any);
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
  const clear = (extra: Record<string, unknown> = {}) => t.mutation(refs().clearForClosedPr, { pr: ids.pr, ...extra }) as Promise<{ cleared: number }>;
  /** `owner` owns the session as a person (a session_owners row and the cache), whoever runs it. */
  const ownedBy = (conv: any, ...owners: any[]) => t.run(async (ctx) => {
    for (const [i, owner] of owners.entries()) await ctx.db.insert("session_owners", { conversation_id: conv, user_id: owner, added_by: owners[0], added_at: i + 1 } as any);
    await ctx.db.patch(conv, { owner_user_id: owners[0] } as any);
  });
  /** What the clear has asked of the scheduler. */
  const jobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
    .filter((j: any) => String(j.name).includes("prSessionClear")).map((j: any) => ({ name: String(j.name).split(":").pop() as string, at: j.scheduledTime as number }))) as Promise<{ name: string; at: number }[]>;
  const kills = () => t.run(async (ctx) => (await ctx.db.query("daemon_commands").collect()).filter((c: any) => c.command === "kill_session").map((c: any) => JSON.parse(c.args))) as Promise<any[]>;
  const stamps = () => t.run(async (ctx) => (await ctx.db.query("pull_request_sessions").collect()).map((l: any) => l.cleared_for ?? null)) as Promise<(number | null)[]>;
  const row = (id: any) => t.run(async (ctx) => ctx.db.get(id)) as Promise<any>;
  const hidden = async (id: any) => !!(await row(id)).inbox_dismissed_at;
  /** A daemon heartbeat for the session: running now, or at another status (a permission prompt). */
  const daemon = (conv: any, agent_status: string) => t.run(async (ctx) => {
    await ctx.db.insert("managed_sessions", { session_id: `m-${++n}`, conversation_id: conv, user_id: ids.ana, pid: 1, started_at: NOW - 100_000, last_heartbeat: NOW, agent_status, agent_status_updated_at: NOW } as any);
  });
  const settle = (conv: any) => t.run(async (ctx) => {
    for (const m of await ctx.db.query("managed_sessions").collect()) if (String(m.conversation_id) === String(conv)) await ctx.db.delete(m._id);
  });
  /** An open AskUserQuestion: the newest message is the agent's poll, and the agent is mid-turn. */
  const poll = async (conv: any) => {
    await daemon(conv, "working");
    await t.run(async (ctx) => { await ctx.db.insert("messages", { conversation_id: conv, role: "assistant", content: "", timestamp: NOW, tool_calls: [{ id: "q", name: "AskUserQuestion", input: "{}" }] } as any); });
  };
  /** A pending `cast decide` for `asked`, in their queue. */
  const decide = (conv: any, asked: any) => t.run(async (ctx) => {
    const d = await ctx.db.insert("session_decisions", {
      conversation_id: conv, session_id: "s-d", user_id: asked, asked_user_ids: [asked], short_id: `sd-${++n}`, question: "Ship it?",
      options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW,
    } as any);
    await ctx.db.insert("decision_inbox", { decision_id: d, user_id: asked, status: "pending", created_at: NOW } as any);
  });
  /** Run what the clear scheduled, soonest first, as the scheduler would, until it asks for nothing more. */
  const drain = async (max = 30) => {
    const ran = new Set<string>();
    const log: { name: string; cleared: number }[] = [];
    for (let i = 0; i < max; i++) {
      const next = await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect())
        .filter((j: any) => String(j.name).includes("prSessionClear") && !ran.has(String(j._id)))
        .sort((a: any, b: any) => a.scheduledTime - b.scheduledTime)[0] ?? null);
      if (!next) return log;
      ran.add(String(next._id));
      const args = (next as any).args[0];
      const name = String((next as any).name).split(":").pop() as string;
      const out = (await t.mutation(refs()[name], args)) as { cleared: number };
      log.push({ name, cleared: out.cleared });
    }
    throw new Error("the clear never stopped asking for another run");
  };
  /** The settle check reads the session as `verdict` (what idleSummary writes once the agent's turn is over). */
  const verdict = (conv: any, v: "done" | "needs_input" = "done") => t.mutation((internal as any).idleSummary.setIdleSummary, { conversation_id: conv, settle_verdict: v });
  /** The agent pins `done` (cast state), through the one writer. */
  const pinDone = (conv: any) => t.run(async (ctx) => { await performSetThreadState(ctx as any, (await ctx.db.get(conv)) as any, "Shipped", "done"); });
  /** The daemon reports a new status for the session (a heartbeat's transition), as its owner. */
  let tokenReady = false;
  const status = async (conv: any, agent_status: "idle" | "working" | "done", ago = 0) => {
    if (!tokenReady) {
      await t.run(async (ctx) => { await ctx.db.insert("api_tokens", { user_id: ids.ana, token_hash: await hashToken("tok-psc"), name: "cli", created_at: 0, last_used_at: 0 } as any); });
      tokenReady = true;
    }
    return t.mutation((api as any).managedSessions.updateAgentStatus, { api_token: "tok-psc", conversation_id: conv, agent_status, client_ts: Date.now() + 5_000 - ago });
  };
  /** What the daemon syncs into the transcript, through the real message mutation, as the session's owner. */
  const sync = (conv: any, msg: Record<string, unknown>) => t.withIdentity({ subject: `${ids.ana}|session` }).mutation(api.messages.addMessage, { conversation_id: conv, ...msg } as any);
  /** The PR wake as it really arrives: a scheduler-origin pending row in a <scheduled-task> frame, then its echo in the transcript. */
  const wake = async (conv: any, at: number) => {
    const content = formatScheduledTask({ title: "pr wake", trigger: "tr-1", event: "pr_merged", body: prWakePrompt("acme/app#12", "pr_merged") });
    // Through the one writer a trigger's wake goes in by, as the scheduler's own send (origin "scheduler").
    await t.run(async (ctx) => { await insertEnqueuedPendingMessage(ctx as any, { conversationId: conv, fromUserId: ids.ana, ownerUserId: ids.ana, content, origin: "scheduler", createdAt: at }); });
    return sync(conv, { role: "user", content, timestamp: at });
  };
  /** A session's open AskUserQuestion, as the agent's message in the transcript. */
  const ask = (conv: any, at: number, id = "toolu_q1") => sync(conv, { role: "assistant", content: "", timestamp: at, tool_calls: [{ id, name: "AskUserQuestion", input: "{}" }] });
  return { t, ids, sync, wake, ask, verdict, pinDone, status, session, link, end, clear, row, hidden, ownedBy, jobs, kills, stamps, daemon, settle, poll, decide, drain };
}
