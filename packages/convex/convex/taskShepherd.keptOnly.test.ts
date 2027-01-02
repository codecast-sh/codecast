// What is kept goes only when the person sends it: a message never carries the words of a comment that is still kept, a
// message that was read does not drop it, and a press is told whichever side of the last message it falls on.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, addComment, shepherdRow, taskShepherdApi, taskShepherdInternal, tokenFor, triggers, type ShepherdWorld } from "./taskShepherd.testkit";

const MIA = { provider: "linear", id: "acc-mia", name: "Mia", bot: false };
const external = { provider: "linear", author: "Mia", author_bot: false };

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}
const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
const trigger = async (w: ShepherdWorld) => (await triggers(w)).at(-1);
const prompt = async (w: ShepherdWorld) => (await trigger(w)).prompt as string;
const fire = async (w: ShepherdWorld) => w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: (await shepherdRow(w)).chain_until ?? 0 });
const tick = () => new Promise((r) => setTimeout(r, 4));
/** A run claims the trigger and finishes: the message was read. */
const read = async (w: ShepherdWorld) => {
  await tick();
  const t = await trigger(w);
  await w.t.run((ctx: any) => ctx.db.patch(t._id, { last_run_at: Date.now(), firing_claimed_at: Date.now(), run_at: undefined, status: "scheduled" }));
  await w.t.mutation(taskShepherdInternal.triggerChanged, { conversation_id: w.ids.session, trigger_id: t._id, mode: "ended" });
};
/** A message handed over and never picked up: past the pickup grace, so the next look rebuilds it. */
const staleUnread = async (w: ShepherdWorld) => { const t = await trigger(w); await w.t.run((ctx: any) => ctx.db.patch(t._id, { run_at: Date.now() - 10 * 60_000 })); };
async function keepComment(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author: "Mia", text, external });
  await note(w, { comment_id: id, author: MIA });
  return id;
}
const keepChange = (w: ShepherdWorld, reason = "edited", detail = "title") => note(w, { tracker: { provider: "linear", name: "Mia" }, changes: [{ reason, detail }] });
/** A teammate's comment: it wakes the session. */
async function hear(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text });
  await note(w, { comment_id: id });
  return id;
}
const line = (w: ShepherdWorld) => w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" }) as Promise<any>;
const tell = (w: ShepherdWorld, args: Record<string, unknown> = {}) => w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1", ...args });
const keptIds = async (w: ShepherdWorld) => ((await shepherdRow(w)).kept ?? []).map((k: any) => String(k.comment_id ?? k.reason));

describe("what is kept is sent only by a press", () => {
  test("two kept, press one: the message has that text alone, after the read the other still has its button, and its press sends it", async () => {
    const w = await shepherded();
    const first = await keepComment(w, "use queue B");
    const second = await keepComment(w, "or maybe queue C");
    await tell(w, { comment_id: first });
    await fire(w);
    expect(await prompt(w)).toContain("use queue B");
    expect(await prompt(w)).not.toContain("or maybe queue C");
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear commented");
    await read(w);
    // Read: the pressed one is over, the other is still kept, and the line still shows it with its id.
    expect(await keptIds(w)).toEqual([String(second)]);
    expect((await line(w)).kept.map((k: any) => k.comment_id)).toEqual([String(second)]);
    await tell(w, { comment_id: second });
    await fire(w);
    expect(await prompt(w)).toContain("or maybe queue C");
    expect(await prompt(w)).not.toContain("use queue B");
    await read(w);
    expect((await shepherdRow(w)).kept).toBeUndefined();
    expect((await shepherdRow(w)).waits ?? []).toEqual([]);
  });

  test("a trusted comment wakes the session while one is kept, and the message names the kept one without its words", async () => {
    const w = await shepherded();
    await keepComment(w, "words nobody confirmed");
    await hear(w, "a teammate's word");
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("a teammate's word");
    expect(await prompt(w)).not.toContain("words nobody confirmed");
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear commented");
    await read(w);
    expect(await keptIds(w)).toHaveLength(1);
    await hear(w, "a second word");
    await fire(w);
    expect(await prompt(w)).not.toContain("words nobody confirmed");
  });

  test("a press while a message is out and unread rebuilds it with the pressed text", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "a kept answer");
    await hear(w, "the word that woke it");
    await fire(w);
    expect(await prompt(w)).not.toContain("a kept answer");
    await staleUnread(w);
    await tell(w, { comment_id: id });
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("a kept answer");
    expect(await prompt(w)).toContain("the word that woke it");
    await read(w);
    expect((await shepherdRow(w)).waits ?? []).toEqual([]);
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });

  test("a press while a run reads the message is told with the next one, and the run's end starts the chain", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "pressed during the run");
    await hear(w, "the word that woke it");
    await fire(w);
    const t = await trigger(w);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { status: "running", firing_claimed_at: Date.now() + 1 }));
    await tell(w, { comment_id: id });
    expect(await fire(w)).toEqual({ woken: false, reason: "retry_scheduled" });
    await tick();
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { status: "scheduled", last_run_at: Date.now(), run_at: undefined }));
    await w.t.mutation(taskShepherdInternal.triggerChanged, { conversation_id: w.ids.session, trigger_id: t._id, mode: "ended" });
    expect((await shepherdRow(w)).waits).toMatchObject([{ comment_id: id, pressed: true }]);
    expect((await shepherdRow(w)).chain_until).toBeTruthy();
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("pressed during the run");
    expect(await prompt(w)).not.toContain("the word that woke it");
  });

  test("a comment pressed after the watermark moved past it still goes out, and is not told twice", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "older than the watermark");
    await hear(w, "wakes it");
    await fire(w);
    await read(w);
    const row = await shepherdRow(w);
    expect(row.told_at).toBeGreaterThan((await w.t.run((ctx: any) => ctx.db.get(id)))._creationTime);
    await tell(w, { comment_id: id });
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("older than the watermark");
    await read(w);
    await hear(w, "and another");
    await fire(w);
    expect(await prompt(w)).not.toContain("older than the watermark");
  });

  test("a press while the hour is spent waits for the next message, and while paused waits for the resume", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "pressed in a limit");
    const stamps = Array.from({ length: 6 }, (_, i) => Date.now() - (5 - i) * 60_000);
    await w.t.run(async (ctx: any) => { const row = await ctx.db.query("task_shepherds").first(); await ctx.db.patch(row._id, { wake_stamps: stamps }); });
    await tell(w, { comment_id: id });
    expect(await fire(w)).toEqual({ woken: false, reason: "limited" });
    expect((await shepherdRow(w)).waits).toMatchObject([{ comment_id: id, pressed: true }]);
    const t = await trigger(w);
    await w.t.run((ctx: any) => ctx.db.patch(t._id, { status: "paused" }));
    expect(await line(w)).toMatchObject({ state: "paused", waiting: 1 });
  });

  test("a pressed comment deleted before the message goes is dropped, and the message has nothing to say of it", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "deleted after the press");
    await hear(w, "the rest");
    await tell(w, { comment_id: id });
    await w.t.run((ctx: any) => ctx.db.delete(id));
    await fire(w);
    expect(await prompt(w)).not.toContain("deleted after the press");
    expect(await prompt(w)).toContain("the rest");
  });

  test("kept changes follow the same rule: named, never sent, still kept after a read, sent by their press", async () => {
    const w = await shepherded();
    await keepChange(w, "edited", "title");
    await hear(w, "wakes it");
    await fire(w);
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear edited it");
    expect(await prompt(w)).not.toContain("What happened:\n- the title was edited");
    await read(w);
    expect(await keptIds(w)).toEqual(["edited"]);
    await tell(w, { changes: true });
    expect((await shepherdRow(w)).waits).toMatchObject([{ reason: "edited" }]);
    await fire(w);
    await read(w);
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });

  test("the CLI's tell with no pick sends everything that is kept", async () => {
    const w = await shepherded();
    await tokenFor(w, w.ids.owner, "tok-owner");
    await keepComment(w, "one");
    await keepComment(w, "two");
    await keepChange(w);
    await w.t.mutation(taskShepherdApi.cli, { api_token: "tok-owner", short_id: "ct-1", action: "tell" });
    await fire(w);
    expect(await prompt(w)).toContain("one");
    expect(await prompt(w)).toContain("two");
    await read(w);
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });

  test("an entry the cap pushes out is still never told without a press", async () => {
    const w = await shepherded();
    await keepComment(w, "the very first, cut for room");
    for (let i = 0; i < 10; i++) await keepComment(w, `kept number ${i}`);
    expect((await shepherdRow(w)).kept).toHaveLength(10);
    await hear(w, "wakes it");
    await fire(w);
    expect(await prompt(w)).not.toContain("the very first, cut for room");
    expect(await prompt(w)).not.toContain("kept number 3");
  });
});
