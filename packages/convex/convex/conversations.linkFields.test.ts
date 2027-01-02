// What a session link sends: the fields its page draws (lib/shareLinkFields),
// on each of the three queries the page and the phone read. Every field of the
// table is filled with its own name, so one added later is covered as it is.
import { describe, expect, test } from "bun:test";
import schema from "./schema";
import { conversationForAccess, getConversation, getConversationPublic, getConversationWithMeta } from "./conversations";
import { SHARE_LINK_CONVERSATION_FIELDS } from "./lib/shareLinkFields";
import { makeFakeDb } from "./testDb";

const ID = "conversations_shared";
const TOKEN = "link-token";
const sent = new Set<string>(SHARE_LINK_CONVERSATION_FIELDS);
const kept = Object.keys((schema.tables.conversations as any).validator.fields).filter((f) => !sent.has(f));
const mark = (field: string) => `value of ${field};`;
// plan_ids is read as a list for the session's own people.
const marked = () => ({ ...Object.fromEntries(kept.map((f) => [f, mark(f)])), plan_ids: [mark("plan_ids")] });

const READS = {
  getConversationWithMeta: async (ctx: any, args: any) => (getConversationWithMeta as any)._handler(ctx, args),
  getConversation: async (ctx: any, args: any) => (getConversation as any)._handler(ctx, args),
  getConversationPublic: async (ctx: any, args: any) => (await (getConversationPublic as any)._handler(ctx, args)).conversation,
};

function world(session: Record<string, unknown> = {}) {
  const db = makeFakeDb({
    conversations: [
      {
        ...marked(),
        _id: ID, user_id: "users_owner", share_token: TOKEN, title: "Sample session", status: "active", agent_type: "claude",
        model: "sample-model", project_path: "/w/sample", git_branch: "main", message_count: 0, started_at: 1, updated_at: 1,
        is_private: true, team_visibility: undefined, temporary_expired_at: undefined, team_id: undefined, ...session,
      },
      { ...marked(), _id: "conversations_origin", user_id: "users_owner", title: "Origin sample", share_token: "origin-token", is_private: true, team_visibility: undefined, temporary_expired_at: undefined, team_id: undefined, owner_user_id: undefined, started_at: 0, updated_at: 0 },
      { _id: "conversations_next", user_id: "users_owner", title: "Next sample", is_private: true, started_at: 2, updated_at: 2 },
    ],
    users: [{ _id: "users_owner", name: "Ada", email: "ada@acme.dev" }],
    plans: [{ _id: "plans_1", user_id: "users_owner", short_id: "pl-1", title: "Sample plan", status: "active" }],
    tasks: [{ _id: "tasks_1", user_id: "users_owner", short_id: "ct-1", title: "Sample task", status: "open" }],
    messages: [], session_owners: [], team_memberships: [], share_redemptions: [],
  });
  return { db, auth: { getUserIdentity: async () => null } };
}

describe("a session link's answer", () => {
  for (const [name, read] of Object.entries(READS)) {
    test(`${name} sends only the fields the page draws`, async () => {
      const got = await read(world(), { conversation_id: ID, share_token: TOKEN, limit: 20 });
      expect(got).toMatchObject({ title: "Sample session", agent_type: "claude", model: "sample-model", project_path: "/w/sample", git_branch: "main" });
      const text = JSON.stringify(got);
      expect(kept.filter((f) => text.includes(mark(f)))).toEqual([]);
    });

    test(`${name} names a plan, task and next session by who reads it`, async () => {
      const got = await read(world({ active_plan_id: "plans_1", active_task_id: "tasks_1", handed_off_from_conversation_id: "conversations_next", handed_off_to_conversation_id: "conversations_next" }), { conversation_id: ID, share_token: TOKEN, limit: 20 });
      expect(JSON.stringify(got)).not.toMatch(/Sample plan|Sample task|Next sample/);
    });
  }

  test("a fork's link names its origin by person, and carries nothing else of it", async () => {
    const got = await READS.getConversationWithMeta(world({ forked_from: "conversations_origin" }), { conversation_id: ID, share_token: TOKEN });
    expect(got.forked_from_details).toEqual({ conversation_id: "conversations_origin", username: expect.any(String) });
  });

  test("the fork's own person still gets its origin whole", async () => {
    const ctx = { ...world({ forked_from: "conversations_origin" }), auth: { getUserIdentity: async () => ({ subject: "users_owner|session" }) } };
    const got = await READS.getConversationWithMeta(ctx, { conversation_id: ID });
    expect(got.forked_from_details).toMatchObject({ title: "Origin sample", share_token: "origin-token", inbox_stashed_at: mark("inbox_stashed_at") });
  });

  test("a field nobody listed is not sent", () => {
    expect(conversationForAccess({ _id: "c", user_id: "u", title: "x", added_later: 1 }, "shared", null)).toEqual({ _id: "c", user_id: "u", title: "x" } as any);
  });

  test("the session's own person still gets its task, plan and next session", async () => {
    const ctx = { ...world({ active_plan_id: "plans_1", active_task_id: "tasks_1", handed_off_to_conversation_id: "conversations_next" }), auth: { getUserIdentity: async () => ({ subject: "users_owner|session" }) } };
    const got = await READS.getConversationWithMeta(ctx, { conversation_id: ID });
    expect(got).toMatchObject({ is_own: true, active_plan: { title: "Sample plan" }, active_task: { title: "Sample task" }, handed_off_to_details: { title: "Next sample" } });
  });
});
