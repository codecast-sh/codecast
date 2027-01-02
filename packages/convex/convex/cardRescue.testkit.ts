// A card with its two readers, for the suites of the stuck card sweep (cardRescue*.test.ts).
import { setSystemTime } from "bun:test";
import { convexTest } from "convex-test";
import { anyApi } from "convex/server";
import schema from "./schema";
import { hashToken } from "./apiTokens";
import { allModules } from "./testModules.testkit";

export const api = anyApi as any;
export const TOKEN = "f".repeat(64);
export const HOUR = 3600_000;
const backends: any[] = [];
/** For each suite's afterEach. */
export async function endWorlds() {
  setSystemTime();
  for (const t of backends.splice(0)) await t.finishAllScheduledFunctions?.(() => {}).catch?.(() => {});
}

/** A machine's Claude login with `percent` of its week used. */
export const claude = (percent: number) => ({ active_email: "a@x.co", profiles: [{ name: "a", email: "a@x.co", usage: { fetched_at: 1, weekly: { percent } } }] });

export type Opts = { asker?: Record<string, unknown>; reader?: Record<string, unknown>; card?: Record<string, unknown>; checks?: Array<[string, string]>; task?: Record<string, unknown>; cards?: number; paused?: boolean; role?: boolean };

export async function world(opts: Opts = {}) {
  const t = convexTest(schema, allModules);
  backends.push(t);
  const now = Date.now();
  const ids = await t.run(async (ctx: any) => {
    const ana = await ctx.db.insert("users", { name: "Ana" });
    const team = await ctx.db.insert("teams", { name: "Acme", created_at: now, invite_code: "x", features: { org: true } } as any);
    await ctx.db.insert("team_memberships", { user_id: ana, team_id: team, role: "admin", joined_at: now } as any);
    await ctx.db.insert("api_tokens", { user_id: ana, token_hash: await hashToken(TOKEN), name: "cli", created_at: now, last_used_at: now });
    // Always online, with room on its Claude account, whatever a suite does to the clock.
    await ctx.db.insert("devices", { user_id: ana, device_id: "laptop", last_seen: now + 400 * 24 * HOUR, local_project_roots: ["/repo"], cc_accounts: claude(10) } as any);
    const conv = (extra: Record<string, unknown>) => ctx.db.insert("conversations", { user_id: ana, team_id: team, agent_type: "claude_code", started_at: now, updated_at: now, message_count: 3, is_private: false, status: "active", project_path: "/repo", ...extra } as any);
    const log = await conv({ session_id: "s-log", short_id: "jx7runl", is_workflow_primary: true });
    const task = await ctx.db.insert("tasks", { short_id: "ct-9", title: "Fee", status: "in_review", task_type: "task", priority: "medium", source: "human", user_id: ana, team_id: team, workspace: `team:${team}`, created_at: now, updated_at: now, ...opts.task } as any);
    const role = opts.role ? await ctx.db.insert("org_roles", { short_id: "or-1", scope_type: "team", team_id: team, host_user_id: ana, name: "Release Captain", handle: "release", scope: { project_ids: [], plan_ids: [] }, reports_to: { kind: "user", user_id: ana }, status: "active", created_by: ana, created_at: now, updated_at: now } as any) : null;
    const cards: any[] = [];
    for (let i = 0; i < (opts.cards ?? 1); i++) {
      const asker = await conv({ session_id: `s-ask${i}`, short_id: `jx7ask${i}`, parent_conversation_id: log, ...opts.asker });
      const readers: any[] = [];
      for (const angle of ["cold", "record"]) readers.push({ angle, conversation_id: await conv({ session_id: `s-${angle}${i}`, short_id: `jx7${angle[0]}r${i}`, parent_conversation_id: asker, is_subagent: true, ...opts.reader }) });
      const card = await ctx.db.insert("session_decisions", {
        conversation_id: asker, session_id: `s-ask${i}`, user_id: ana, short_id: `sd-${i + 1}`, question: `Ship change ${i + 1}?`, options: [{ label: "Ship" }, { label: "No" }],
        blocking: true, status: "checking", check_version: 2, report_slug: "Page01", readers, task_id: task, team_id: team, asked_user_ids: [ana],
        checks: (opts.checks ?? []).map(([angle, verdict]) => ({ angle, verdict, findings: `${angle} says ${verdict}`, at: now, conversation_id: readers.find((r) => r.angle === angle).conversation_id })),
        held_delivery: { queue: true, announce: true, carried: false }, created_at: now, updated_at: now, ...opts.card,
      } as any);
      if (opts.paused) await ctx.db.patch(card, { workflow_run_id: await ctx.db.insert("workflow_runs", { user_id: ana, workflow_name: "fix", status: "paused", node_statuses: [], primary_conversation_id: log, gate_node_id: "decide", gate_decision_id: card, created_at: now, updated_at: now } as any) });
      cards.push({ card, asker, readers });
    }
    return { ana, team, task, log, role, cards };
  });
  const { card, asker, readers } = ids.cards[0];
  const get = (id: any) => t.run((ctx: any) => ctx.db.get(id)) as Promise<any>;
  const patch = (id: any, p: any) => t.run((ctx: any) => ctx.db.patch(id, p));
  const all = (table: string) => t.run((ctx: any) => ctx.db.query(table).collect()) as Promise<any[]>;
  const step = () => t.mutation(api.cardRescue.move, { decision_id: card });
  const pass = (dry = false) => t.mutation(api.cardRescue.sweep, { dry }) as Promise<{ cards: any[]; starts: Record<string, number> }>;
  const sweep = async (dry = false) => (await pass(dry)).cards;
  const sentTo = async (id: any) => (await all("pending_messages")).filter((m) => String(m.conversation_id) === String(id)).map((m) => String(m.content));
  const verdict = (session: string, v: string) => t.mutation(api.decisionReaders.readVerdict, { api_token: TOKEN, decision_id: "sd-1", session_id: session, verdict: v, findings: "Checked." }) as Promise<any>;
  // The rescue's clock moves by dating what it recorded back.
  const later = async (ms: number) => {
    const r = (await get(card)).read_rescue;
    await patch(card, { read_rescue: { ...r, ...(r.started_at ? { started_at: r.started_at - ms } : {}), ...(r.told ? { told: { ...r.told, at: r.told.at - ms } } : {}) } });
  };
  return { t, ...ids, card, asker, readers, get, patch, all, step, pass, sweep, sentTo, verdict, later };
}
export const DEAD = { inbox_killed_at: 1 };
