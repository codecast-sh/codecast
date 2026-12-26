// What the open-route sweep seeds beyond sessions, tasks and docs: the work objects that name a session by its title.
// Each of the four sessions gets one of each, tied to it: a trigger (as its creator, origin and last run), a priority it
// is mapped to (with a task of its own on it), a proposal it posted, a role it stands for, and a say on a page's state.
// None of their own words carries a marker, so a marker in an answer came from a session's title or state line.
import type { Id } from "./_generated/dataModel";
import { countSessionSend } from "./lib/sessionSendDaily";

export type Seeded = { key: string; conv: Id<"conversations">; marker: string; n: number };

export async function seedWorkObjects(ctx: any, w: { ana: Id<"users"> }, ids: Record<string, string>, team: Id<"teams">, project: Id<"projects">, seeded: Seeded[], now: number) {
  const workspace = `team:${team}`;
  await ctx.db.patch(team, { features: { org: true, chat: true, priorities: true } });
  // Priority sessions on, so the writes that need one (set, check, link) get past their gate.
  await ctx.db.patch(w.ana, { experiments: ["priority_sessions"] });
  const bot = await ctx.db.insert("users", { name: "Bot", is_bot: true } as any);
  const storage = await ctx.storage.store(new Blob(["<html></html>"], { type: "text/html" }));
  const artifact = await ctx.db.insert("artifacts", { slug: "sweep-page", user_id: w.ana, title: "Sweep page", storage_id: storage, size: 13, version: 1, created_at: now, updated_at: now } as any);
  await ctx.db.insert("page_state_config", { artifact_id: artifact, collections_json: JSON.stringify([{ id: "notes", read: "owner", write: "owner", own: false }]), workspace: `user:${w.ana}`, updated_at: now });
  Object.assign(ids, { artifacts: String(artifact), page: "sweep-page" });
  await seedLoose(ctx, w.ana, team, now, [{ marker: "zqmarkquiet", quiet: true }, { marker: "zqmarkplain", quiet: false }]);
  for (const { key, conv, n } of seeded) {
    const role = await ctx.db.insert("org_roles", {
      short_id: `or-${n}`, scope_type: "team", team_id: team, host_user_id: w.ana, name: `Role ${key}`, handle: `role-${key.toLowerCase()}`,
      scope: { project_ids: [project], plan_ids: [] }, reports_to: { kind: "user", user_id: w.ana }, status: "active", created_by: w.ana, created_at: now, updated_at: now,
    });
    const anchor = await ctx.db.insert("anchors", { scope_type: "team", team_id: team, host_user_id: w.ana, bot_user_id: bot, name: `Role ${key}`, org_role_id: role, conversation_id: conv, status: "active", created_at: now } as any);
    await ctx.db.patch(role, { anchor_id: anchor });
    const priority = await ctx.db.insert("priorities", {
      user_id: w.ana, workspace, short_id: `pri-${n}`, title: `Priority ${key}`, summary: "", status: "active", refs: [{ kind: "task", id: `ct-${900 + n}` }],
      first_seen_at: now - 86_400_000, last_active_at: now, written_at: now, created_at: now, updated_at: now,
    });
    // thread_state is the state line a session writes about itself (org.stateOf reads it).
    await ctx.db.patch(conv, { priority_id: priority, standing_role_id: role, anchor_id: anchor, thread_state: `${seededMarker(seeded, key)} state line`, thread_state_status: "working", thread_state_at: now });
    // The person typed in it today: priorities/history names the sessions a day's typing went to.
    await countSessionSend(ctx, { user_id: w.ana, conversation_id: conv, timestamp: now });
    // A secret of the person's own that this session used: the trail names the session by its title.
    const secret = await ctx.db.insert("secrets", { workspace: `user:${w.ana}`, short_id: `sec-${n}`, name: `key-${key}`, kind: "key", status: "ready", created_by: w.ana, created_at: now, updated_at: now } as any);
    await ctx.db.insert("secret_events", { secret_id: secret, workspace: `user:${w.ana}`, secret_name: `key-${key}`, secret_short_id: `sec-${n}`, kind: "read", actor_user_id: w.ana, conversation_id: conv, purpose: "get", at: now });
    ids[`secret_${key}`] = `sec-${n}`;
    const trigger = await ctx.db.insert("agent_tasks", {
      user_id: w.ana, short_id: `tr-${n}`, title: `Trigger ${key}`, prompt: "run it", schedule_type: "recurring", interval_ms: 3_600_000, run_at: now + 3_600_000, mode: "propose", status: "scheduled", retry_count: 0, run_count: 1, created_at: now,
      project_path: "/repo", originating_conversation_id: conv, created_by_conversation_id: conv, last_run_conversation_id: conv, last_run_at: now,
    } as any);
    // A trigger that names its sessions by uuid alone: the list finds the rows by it (agentTasks withResolvedRunConversations).
    const row = await ctx.db.get(conv);
    await ctx.db.insert("agent_tasks", {
      user_id: w.ana, short_id: `tu-${n}`, title: `Uuid trigger ${key}`, prompt: "run it", schedule_type: "recurring", interval_ms: 3_600_000, run_at: now + 3_600_000, mode: "propose", status: "scheduled", retry_count: 0, run_count: 1, created_at: now,
      project_path: "/repo", last_run_session_uuid: row.session_id, created_by_session_uuid: row.session_id, last_run_at: now,
    } as any);
    // A session working for the role, seen from the role's brief as one of its hands, as quiet as the session it is seeded beside.
    const hand = await ctx.db.insert("conversations", {
      user_id: w.ana, agent_type: "claude_code", session_id: `sess-hand-${n}`, title: `${seededMarker(seeded, key)} hand`, started_at: now, updated_at: now, message_count: 2, status: "active", project_path: "/repo",
      cli_flags: "--interactive", team_id: team, is_private: false, team_visibility: "full", org_role_id: role, ...(row.no_memory ? { no_memory: true } : {}),
    });
    await ctx.db.patch(hand, { short_id: `jxhan${n}` });
    await ctx.db.insert("agent_tasks", {
      user_id: w.ana, short_id: `tw-${n}`, title: `Watch ${key}`, prompt: "page changed", schedule_type: "event", mode: "propose", status: "scheduled", retry_count: 0, run_count: 0, created_at: now,
      event_filter: { event_type: "page_state", page_id: String(artifact) }, originating_conversation_id: conv,
    } as any);
    const proposal = await ctx.db.insert("org_proposals", {
      short_id: `op-${n}`, team_id: team, author: { kind: "session", id: String(conv) }, created_by: w.ana, title: `Proposal ${key}`, summary_md: "Move things.", mode: "review", status: "open",
      thread_conversation_id: conv, created_at: now, updated_at: now,
    });
    await ctx.db.insert("org_proposal_changes", { proposal_id: proposal, seq: 1, change: { kind: "create_project", title: "New" }, rationale: "because", evidence: [], status: "proposed" } as any);
    await ctx.db.insert("page_state", { artifact_id: artifact, collection: "notes", key: `k-${key}`, value_json: "1", author_user_id: w.ana, author_conversation_id: conv, created_at: now, updated_at: now });
    Object.assign(ids, { [`role_${key}`]: `or-${n}`, [`trigger_${key}`]: String(trigger), [`priority_${key}`]: `pri-${n}`, [`proposal_${key}`]: `op-${n}` });
  }
}

/** Two sessions of no priority, typed in today and shared with the team: priorities/history lists them as the day's unassigned work, by title. */
async function seedLoose(ctx: any, ana: Id<"users">, team: Id<"teams">, now: number, loose: Array<{ marker: string; quiet: boolean }>) {
  for (const { marker, quiet } of loose) {
    const conv = await ctx.db.insert("conversations", {
      user_id: ana, agent_type: "claude_code", session_id: `sess-loose-${quiet ? "quiet" : "plain"}`, title: `${marker} loose title`, started_at: now, updated_at: now, message_count: 2, status: "active", project_path: "/repo",
      cli_flags: "--interactive", team_id: team, is_private: false, team_visibility: "full", ...(quiet ? { no_memory: true } : {}),
    });
    await ctx.db.patch(conv, { short_id: `jxloo${quiet ? "q" : "p"}` });
    await countSessionSend(ctx, { user_id: ana, conversation_id: conv, timestamp: now });
  }
}

const seededMarker = (seeded: Seeded[], key: string) => seeded.find((s) => s.key === key)!.marker;
