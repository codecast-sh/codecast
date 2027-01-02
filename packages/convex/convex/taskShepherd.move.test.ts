// Moving a shepherd that is on to another of the person's own sessions keeps what it held: what waited, what is kept,
// what the last message already told. The old session hears nothing of it afterwards.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, addComment, shepherdRow, taskShepherdApi, taskShepherdInternal, triggers, type ShepherdWorld } from "./taskShepherd.testkit";

const MIA = { provider: "linear", id: "acc-mia", name: "Mia", bot: false };
const external = { provider: "linear", author: "Mia", author_bot: false };

async function world() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  const second = await w.t.run((ctx: any) => ctx.db.insert("conversations", { user_id: w.ids.owner, title: "Second session", status: "active", session_id: "second-session", agent_type: "claude_code", created_at: Date.now() - 5000, updated_at: Date.now() }));
  return { w, second };
}
const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
async function hear(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text });
  await note(w, { comment_id: id });
  return id;
}
async function keepComment(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author: "Mia", text, external });
  await note(w, { comment_id: id, author: MIA });
  return id;
}
const move = (w: ShepherdWorld, to: string) => w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: to, enabled: true });
const triggerOf = async (w: ShepherdWorld, conversation: string) => (await triggers(w)).find((t: any) => String(t.originating_conversation_id) === String(conversation));
const fireFor = async (w: ShepherdWorld, conversation: string) => w.t.mutation(taskShepherdInternal.wake, { conversation_id: conversation, attempt: 1, chain: (await shepherdRow(w)).chain_until ?? 0 });

describe("moving a shepherd to another own session", () => {
  test("a wait in its first window, a message out and unread and a kept comment all go with it, and the new session's chain starts", async () => {
    const { w, second } = await world();
    const keptId = await keepComment(w, "words nobody confirmed");
    await hear(w, "the first word");
    await fireFor(w, w.ids.session);
    expect(await shepherdRow(w)).toMatchObject({ sent_at: expect.any(Number) });
    await hear(w, "a word in the first window");
    const before = await shepherdRow(w);
    await move(w, second);
    const row = await shepherdRow(w);
    expect(String(row.conversation_id)).toBe(String(second));
    expect(row).toMatchObject({ enabled: true, told_at: before.told_at });
    expect(row.sent_at).toBeUndefined();
    expect(row.waits.map((x: any) => x.reason)).toEqual(["comment", "comment"]);
    expect(row.kept.map((k: any) => String(k.comment_id))).toEqual([String(keptId)]);
    expect(row.chain_until).toBeTruthy();
    expect(await fireFor(w, second)).toMatchObject({ woken: true });
    const prompt = (await triggerOf(w, second)).prompt as string;
    expect(prompt).toContain("the first word");
    expect(prompt).toContain("a word in the first window");
    expect(prompt).not.toContain("words nobody confirmed");
    expect(prompt).toContain("Kept, not sent: Mia, Linear commented");
  });

  test("what the last message told and a run read is not carried, so the new session is not told it again", async () => {
    const { w, second } = await world();
    await hear(w, "already heard");
    await fireFor(w, w.ids.session);
    const sent = (await shepherdRow(w)).sent_at;
    await new Promise((r) => setTimeout(r, 4));
    const t = await triggerOf(w, w.ids.session);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { last_run_at: Date.now(), firing_claimed_at: Date.now(), run_at: undefined, status: "scheduled" }));
    await hear(w, "not yet heard");
    await move(w, second);
    const row = await shepherdRow(w);
    expect(row.told_at).toBe(sent);
    expect(row.waits).toHaveLength(1);
    await fireFor(w, second);
    const prompt = (await triggerOf(w, second)).prompt as string;
    expect(prompt).toContain("not yet heard");
    expect(prompt).not.toContain("already heard");
  });

  test("the old session gets nothing afterwards: its trigger stands down and its chain is stale", async () => {
    const { w, second } = await world();
    await hear(w, "waits");
    const chain = (await shepherdRow(w)).chain_until;
    await move(w, second);
    expect(await w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain })).toEqual({ woken: false, reason: "stale" });
    expect((await triggerOf(w, w.ids.session)).status).toBe("completed");
    expect((await triggerOf(w, w.ids.session)).prompt).not.toContain("waits");
  });

  test("a move that has nothing waiting starts no chain, and turning on from off still starts clean", async () => {
    const { w, second } = await world();
    await move(w, second);
    expect((await shepherdRow(w)).chain_until).toBeUndefined();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    await hear(w, "while off");
    await move(w, w.ids.session);
    const row = await shepherdRow(w);
    expect(row.waits).toBeUndefined();
    expect(row.kept).toBeUndefined();
  });
});
