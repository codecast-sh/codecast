import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { deriveConversationVerdict } from "./lib/conversationVerdict";
import { openDialogOf, waitReachedPeople } from "@codecast/shared/contracts";

setDefaultTimeout(120_000);

// The daemon closes a dialog's card a minute or more after the dialog left the
// screen, or at its next start. A wait the agent began in between is not what
// that close answers. Run through the real batch write.
const T = Date.now() - 600_000;
const CARD = "interactive-prompt-s1-abc123";
const card = (id = CARD, at = T) => ({ message_uuid: id, role: "assistant" as const, content: "", timestamp: at, tool_calls: [{ id, name: "AskUserQuestion", input: JSON.stringify({ questions: [{ question: `Trust ${id}?`, options: [{ label: "Yes" }], terminalDialog: true }] }) }] });
const close = (content = "Closed in the terminal") => ({ message_uuid: `${CARD}-closed`, role: "user" as const, content: "", timestamp: T + 300_000, tool_results: [{ tool_use_id: CARD, content }] });
const words = { message_uuid: "turn-1", role: "assistant" as const, content: "Which one should I ship?", timestamp: T + 60_000 };

async function session() {
  const t = convexTest(schema, allModules);
  const { user, conv } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Ada" } as any);
    const conv = await ctx.db.insert("conversations", { user_id: user, agent_type: "claude_code", session_id: "s1", started_at: 1, updated_at: 1, message_count: 0, status: "active", skip_title_generation: true } as any);
    await ctx.db.insert("managed_sessions", { session_id: "s1", conversation_id: conv, user_id: user, pid: 1, started_at: 1, last_heartbeat: Date.now(), agent_status: "idle", agent_status_updated_at: T + 61_000 } as any);
    return { user, conv };
  });
  const row = () => t.run(async (ctx) => ctx.db.get(conv)) as Promise<any>;
  return {
    row,
    sync: (...messages: any[]) => t.withIdentity({ subject: `${user}|session` }).mutation(api.messages.addMessages, { conversation_id: conv, messages }),
    syncOne: (message: any) => t.withIdentity({ subject: `${user}|session` }).mutation(api.messages.addMessage, { conversation_id: conv, ...message }),
    /** The wait was passed to the person, as escalateWait stamps it. */
    passToPerson: () => t.run(async (ctx) => { const c: any = await ctx.db.get(conv); await ctx.db.patch(conv, { wait_up_at: T + 70_000, wait_up_count: c.message_count, wait_up_person: user, needs_input_notified_key: `${c.message_count}:idle` } as any); }),
    transcript: () => t.run(async (ctx) => (await ctx.db.query("messages").withIndex("by_conversation_timestamp", (q) => q.eq("conversation_id", conv)).collect()).map((m) => m.message_uuid)),
    state: () => t.run(async (ctx) => (await deriveConversationVerdict(ctx, await ctx.db.get(conv), await ctx.db.query("managed_sessions").first(), Date.now())).state),
  };
}

test("a close that lands after the agent asked something else leaves that wait with its person", async () => {
  const s = await session();
  await s.sync(card());
  await s.sync(words);
  await s.passToPerson();
  const before = await s.row(), state = await s.state();
  expect(state).toBe("needs_input");
  await s.sync(close());
  const after = await s.row();
  expect(waitReachedPeople(after)).toBe(true);
  expect(after).toMatchObject({ message_count: 3, wait_up_count: 3, needs_input_notified_key: "3:idle", last_message_role: "assistant", updated_at: before.updated_at });
  expect(after.last_message_preview).toBe(before.last_message_preview);
  expect(await s.state()).toBe(state);
  expect(await s.transcript()).toEqual([CARD, `${CARD}-closed`, "turn-1"]);
  // The daemon's retry of the same close changes nothing more.
  await s.sync(close());
  expect(await s.row()).toMatchObject({ message_count: 3, wait_up_count: 3 });
});

test("a close with its card still the newest message ends the dialog and its wait", async () => {
  const s = await session();
  await s.sync(card());
  expect(openDialogOf(await s.row())).not.toBeNull();
  await s.passToPerson();
  await s.sync(close());
  const row = await s.row();
  expect([openDialogOf(row), waitReachedPeople(row), row.last_message_role]).toEqual([null, false, "user"]);
});

test("a late close of one dialog leaves a newer one open", async () => {
  const s = await session();
  await s.sync(card());
  await s.sync(card("interactive-prompt-s1-def456", T + 60_000));
  const open = openDialogOf(await s.row());
  await s.sync(close());
  expect(open).not.toBeNull();
  expect(openDialogOf(await s.row())).toEqual(open);
});

test("whoever closed it at the terminal still counts as there; a lapsed deadline does not", async () => {
  for (const [content, at] of [["Closed in the terminal", T + 300_000], ["Timed out in the terminal", undefined]] as const) {
    const s = await session();
    await s.sync(card());
    await s.sync(words);
    await s.sync(close(content));
    expect((await s.row()).last_person_turn_at).toBe(at);
  }
});

test("a card that lands after what the session said since opens nothing, on either write path", async () => {
  for (const path of ["sync", "syncOne"] as const) {
    const s = await session();
    await s[path](words);
    await s.passToPerson();
    await s[path](card());
    expect([openDialogOf(await s.row()), waitReachedPeople(await s.row())]).toEqual([null, true]);
    await s[path](close());
    expect(openDialogOf(await s.row())).toBeNull();
  }
});

test("a message of the card's very instant does not keep its dialog open past the close", async () => {
  const s = await session();
  await s.sync(card());
  await s.sync({ ...words, timestamp: T });
  expect(openDialogOf(await s.row())).not.toBeNull();
  await s.sync(close());
  expect(openDialogOf(await s.row())).toBeNull();
});
