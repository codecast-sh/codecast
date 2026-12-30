import { parseScheduledTask } from "@codecast/shared/contracts";
import { settledIdleWorld, type Rec } from "./notifications.needsInput.testkit";

// The worlds the owners model tests share: a session owned by a role, and one started by another session.
export const now = Date.now();
export const told = (tables: Record<string, Rec[]>, conv: string) => (tables.pending_messages ?? []).filter((m) => m.conversation_id === conv).map((m) => parseScheduledTask(m.content));
// Shared with team1 in full: whoever a wait reaches must be able to open it.
export const blocked = { short_id: "jx7wait", team_id: "team1", is_private: false, thread_state_status: "blocked", thread_state: "Which price band for Texas?", thread_state_at: now - 30_000 };
export const member = (user_id: string, role = "member") => ({ _id: `tm_${user_id}`, user_id, team_id: "team1", role, joined_at: 1, visibility: "full" });
export const teams = (flag: boolean) => [{ _id: "team1", features: { org: true, ...(flag ? { session_owners: true } : {}) } }];

export const roleWorld = (flag: boolean) => {
  const world = settledIdleWorld({
    conv: { ...blocked, org_role_id: "role_r" },
    extra: {
      teams: teams(flag),
      team_memberships: [member("u1")],
      org_roles: [{ _id: "role_r", handle: "growth", name: "Growth lead", status: "active", team_id: "team1", anchor_id: "anchor_r", reports_to: { kind: "user", user_id: "u1" } }],
      anchors: [{ _id: "anchor_r", conversation_id: "standing_r", status: "active" }],
      agent_tasks: [],
      pending_messages: [],
      session_owners: [],
    },
  });
  world.tables.conversations.push({ _id: "standing_r", user_id: "u1", title: "growth lead", status: "active", team_id: "team1", message_count: 40, updated_at: now - 60_000, standing_role_id: "role_r", anchor_id: "anchor_r", persistent: true });
  return world;
};

// A worker nested under "parent", which owns it; a plain spawn (spawned_by alone) is its peer.
export const nested: Rec = { parent_conversation_id: "parent" };
export const peer: Rec = { spawned_by_conversation_id: "parent", agent_name: "worker" };
export const parentWorld = (flag: boolean, parent: Rec = {}, link: Rec = nested) => {
  const world = settledIdleWorld({
    conv: { ...blocked, ...link },
    extra: { teams: teams(flag), pending_messages: [], session_owners: [] },
  });
  world.tables.conversations.push({ _id: "parent", user_id: "u1", title: "Lead session", status: "active", team_id: "team1", message_count: 30, updated_at: now - 60_000, ...parent });
  return world;
};
