import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { getConversationMessages, getConversationWithMeta } from "./conversations";
import { CHECKED_CHILDREN_LIMIT, childrenForReader } from "./lib/access";

// The sessions a conversation lists under itself, per reader: each one is
// listed by the rule that opens it, or by a link of its own.

const RUNNER = "users_runner" as any;
const COOWNER = "users_coowner" as any;
const MATE = "users_mate" as any;
const GUEST = "users_guest" as any;
const TEAM = "teams_a" as any;
const OTHER = "teams_b" as any;

const child = (id: string, over: Record<string, unknown> = {}) => ({
  _id: id, user_id: RUNNER, parent_conversation_id: "parent", is_private: true, title: `title ${id}`,
  session_id: `s-${id}`, agent_type: "claude_code", status: "active", started_at: 2, updated_at: 2, message_count: 1, ...over,
});

const PRIVATE = ["worker", "described", "legacy", "dragged", "handoff", "inline"];

function fixture() {
  const children = [
    child("teamworker", { is_subagent: true, is_private: false, team_id: TEAM, team_visibility: "full" }),
    child("summaryworker", { is_subagent: true, is_private: false, team_id: TEAM, team_visibility: "summary" }),
    child("worker", { is_subagent: true }),
    child("described", { is_subagent: true, subagent_description: "name described" }),
    // Matched to the parent's tool call by its first message.
    child("legacy", { is_subagent: true }),
    child("dragged"),
    child("handoff", { parent_message_uuid: "plan-handoff" }),
    child("inline", { parent_message_uuid: "uuid-inline" }),
    child("linked", { is_subagent: true, share_token: "tok-linked", subagent_description: "name linked" }),
    child("expired", { is_subagent: true, share_token: "tok-expired", temporary_expired_at: 5 }),
    child("coowned", { is_subagent: true, owner_user_id: COOWNER }),
  ];
  return makeFakeDb({
    users: [
      { _id: RUNNER, name: "Runner", email: "runner@a.test", team_id: TEAM, active_team_id: TEAM },
      { _id: COOWNER, name: "Coowner", email: "coowner@a.test", team_id: TEAM, active_team_id: TEAM },
      { _id: MATE, name: "Mate", email: "mate@a.test", team_id: TEAM, active_team_id: TEAM },
      { _id: GUEST, name: "Guest", email: "guest@b.test", team_id: OTHER, active_team_id: OTHER },
    ],
    teams: [{ _id: TEAM, name: "A" }, { _id: OTHER, name: "B" }],
    team_memberships: [
      { _id: "tm_r", team_id: TEAM, user_id: RUNNER, role: "admin", visibility: "full" },
      { _id: "tm_c", team_id: TEAM, user_id: COOWNER, role: "member", visibility: "full" },
      { _id: "tm_m", team_id: TEAM, user_id: MATE, role: "member", visibility: "full" },
      { _id: "tm_g", team_id: OTHER, user_id: GUEST, role: "admin", visibility: "full" },
    ],
    conversations: [
      {
        _id: "parent", user_id: RUNNER, owner_user_id: COOWNER, team_id: TEAM, is_private: false, team_visibility: "full", title: "Parent",
        session_id: "s-parent", agent_type: "claude_code", status: "active", started_at: 1, updated_at: 10, message_count: 1, share_token: "tok-parent",
      },
      ...children,
    ],
    messages: [
      {
        _id: "m-parent", conversation_id: "parent", message_uuid: "uuid-task", role: "assistant", content: "on it", timestamp: 1,
        tool_calls: [{ id: "t1", name: "Task", input: JSON.stringify({ prompt: "water the roses", description: "roses" }) }],
      },
      ...children.map((c) => ({
        _id: `m-${c._id}`, conversation_id: c._id, message_uuid: `uuid-of-${c._id}`, role: "user", timestamp: 2,
        content: c._id === "legacy" ? "water the roses" : `first words ${c._id}`,
      })),
    ],
  });
}

const ctx = (db: any, user: string | null) => ({
  db,
  auth: { getUserIdentity: async () => (user ? { subject: `${user}|session` } : null) },
  scheduler: { runAfter: async () => null },
});
const page = (user: string | null, share_token?: string) =>
  (getConversationWithMeta as any)._handler(ctx(fixture(), user), { conversation_id: "parent", share_token });
const messages = (user: string | null) => (getConversationMessages as any)._handler(ctx(fixture(), user), { conversation_id: "parent" });

const listed = (r: any): string[] => r.child_conversations.map((c: any) => c._id).sort();
/** Every id the result carries for a child, whichever field it sits in. */
const named = (r: any): string[] => [...new Set<string>([
  ...listed(r),
  ...(r.child_by_parent_uuid_entries ?? Object.entries(r.child_conversation_map ?? {})).map(([, id]: [string, string]) => id),
  ...r.agent_name_entries.map(([, id]: [string, string]) => id),
])].sort();
const childText = (r: any) => JSON.stringify([r.child_conversations, r.child_by_parent_uuid_entries, r.child_conversation_map, r.agent_name_entries]);

const READERS: Array<[string, () => Promise<any>, string[]]> = [
  ["the link, signed out", () => page(null, "tok-parent"), ["linked"]],
  ["the link, signed in", () => page(GUEST, "tok-parent"), ["linked"]],
  ["a teammate", () => page(MATE), ["linked", "teamworker"]],
  ["a teammate, with the messages", () => messages(MATE), ["linked", "teamworker"]],
  ["an owner who does not run it", () => page(COOWNER), ["coowned", "linked", "teamworker"]],
  ["an owner who does not run it, with the messages", () => messages(COOWNER), ["coowned", "linked", "teamworker"]],
];

describe("the sessions listed under a conversation", () => {
  for (const [reader, read, expected] of READERS) {
    test(`${reader}: only those that open for this reader`, async () => {
      const r = await read();
      expect(listed(r)).toEqual(expected);
      expect(named(r)).toEqual(expected);
      for (const id of PRIVATE) {
        for (const text of [`title ${id}`, `first words ${id}`, `name ${id}`]) expect(childText(r)).not.toContain(text);
      }
      expect(childText(r)).toContain("first words linked");
    });
  }

  for (const [name, read] of [["the page", () => page(RUNNER)], ["the messages", () => messages(RUNNER)]] as const) {
    test(`${name}: the person who runs them sees every one`, async () => {
      const r = await read();
      expect(listed(r)).toEqual(["coowned", "dragged", "handoff", "inline", "legacy", "linked", "summaryworker", "teamworker", "described", "worker"].sort());
      const byId = Object.fromEntries(r.child_conversations.map((c: any) => [c._id, c]));
      expect(byId.worker).toMatchObject({ title: "title worker", is_subagent: true, first_message_preview: "first words worker" });
      expect(childText(r)).toContain("uuid-inline");
      expect(Object.fromEntries(r.agent_name_entries)).toMatchObject({ "name described": "described", "name linked": "linked", roses: "legacy" });
    });
  }

  test("a very long list keeps the newest of other people's, and all of one's own", async () => {
    const { db } = ctx(fixture(), null);
    const many = Array.from({ length: CHECKED_CHILDREN_LIMIT + 20 }, (_, i) =>
      child(`many${i}`, { is_private: false, team_id: TEAM, team_visibility: "full" })) as any[];
    expect((await childrenForReader({ db }, MATE, many)).map((c) => String(c._id))).toEqual(many.slice(0, CHECKED_CHILDREN_LIMIT).map((c) => c._id));
    expect(await childrenForReader({ db }, RUNNER, many)).toHaveLength(many.length);
  });
});
