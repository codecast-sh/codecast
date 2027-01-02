// The last gaps of the kept list: a kept edit of the description, a press that meets a close, a press among many
// comments, a kill and its undo, and the cost of judging one writer's comments.
import { describe, expect, test } from "bun:test";
import { commentJudge } from "./lib/taskShepherdBrief";
import { shepherdWorld, addComment, shepherdRow, taskShepherdApi, taskShepherdInternal, triggers, type ShepherdWorld } from "./taskShepherd.testkit";

const MIA = { provider: "linear", id: "acc-mia", name: "Mia", bot: false };
const external = { provider: "linear", author: "Mia", author_bot: false };

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}
const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
const prompt = async (w: ShepherdWorld) => ((await triggers(w)).at(-1) as any).prompt as string;
const fire = async (w: ShepherdWorld) => w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: (await shepherdRow(w)).chain_until ?? 0 });
const tell = (w: ShepherdWorld, args: Record<string, unknown> = {}) => w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1", ...args });
const reopen = (w: ShepherdWorld) => note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "reopened" }] });
const changed = async (w: ShepherdWorld, mode: string) => w.t.mutation(taskShepherdInternal.triggerChanged, { conversation_id: w.ids.session, trigger_id: ((await triggers(w)).at(-1) as any)._id, mode });
async function keepComment(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author: "Mia", text, external });
  await note(w, { comment_id: id, author: MIA });
  return id;
}
async function hear(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text });
  await note(w, { comment_id: id });
  return id;
}
const keepEdit = (w: ShepherdWorld, detail: string) => note(w, { tracker: { provider: "linear", name: "Mia" }, changes: [{ reason: "edited", detail }] });
const teammateEdit = (w: ShepherdWorld, detail: string) => note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "edited", detail }] });
const setDescription = (w: ShepherdWorld, description: string) => w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { description }));

describe("the description is not printed while a kept edit of it stands", () => {
  for (const order of ["kept first", "teammate first"]) {
    test(`${order}: the message says it changed and does not print it, the title stays`, async () => {
      const w = await shepherded();
      await setDescription(w, "a rewrite nobody confirmed");
      if (order === "kept first") { await keepEdit(w, "description"); await teammateEdit(w, "description"); }
      else { await teammateEdit(w, "description"); await keepEdit(w, "description"); }
      await fire(w);
      const text = await prompt(w);
      expect(text).not.toContain("a rewrite nobody confirmed");
      expect(text).toContain("its description changed");
      expect(text).toContain("Pick a queue");
    });
  }

  test("a kept edit of the title leaves the description printed, and a pressed description edit prints it", async () => {
    const w = await shepherded();
    await setDescription(w, "the teammate's own words");
    await keepEdit(w, "title");
    await teammateEdit(w, "description");
    await fire(w);
    expect(await prompt(w)).toContain("the teammate's own words");
    const v = await shepherded();
    await setDescription(v, "printed after the press");
    await keepEdit(v, "description");
    await hear(v, "wakes it");
    await tell(v, { changes: true });
    await fire(v);
    expect(await prompt(v)).toContain("printed after the press");
  });
});

describe("a press before a close is sent with the reopen", () => {
  test("a pressed comment and a pressed change survive the close, the line shows nothing, the reopen sends them", async () => {
    const w = await shepherded();
    await keepComment(w, "pressed before the close");
    await keepEdit(w, "title");
    await tell(w);
    await note(w, { closed: "done" });
    const row = await shepherdRow(w);
    expect(row.waits.map((x: any) => x.reason).sort()).toEqual(["comment", "edited"]);
    expect(row.waits.every((x: any) => x.pressed)).toBe(true);
    expect((await w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" }) as any)).toMatchObject({ state: "off", waiting: 0 });
    await reopen(w);
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("pressed before the close");
    expect(text).toContain("its title changed");
  });

  test("the same when the wake finds the task done", async () => {
    const w = await shepherded();
    await keepComment(w, "pressed before a quiet close");
    await tell(w, {});
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "done" }));
    await fire(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    expect((await shepherdRow(w)).waits).toHaveLength(1);
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "open" }));
    await reopen(w);
    await fire(w);
    expect(await prompt(w)).toContain("pressed before a quiet close");
  });

  test("the owner's own reopen wakes nothing itself, and still sends what was pressed", async () => {
    const w = await shepherded();
    await keepComment(w, "pressed, then the owner reopens");
    await tell(w);
    await note(w, { closed: "done" });
    await note(w, { by: { user_id: w.ids.owner }, changes: [{ reason: "reopened" }] });
    await fire(w);
    expect(await prompt(w)).toContain("pressed, then the owner reopens");
  });

  test("a wait nobody pressed is still cleared by the close", async () => {
    const w = await shepherded();
    await hear(w, "a wake before the close");
    await note(w, { closed: "done" });
    expect((await shepherdRow(w)).waits).toBeUndefined();
  });
});

describe("a press among many comments is shown first", () => {
  test("a pressed old comment and more than 25 newer ones: the press is in the message", async () => {
    const w = await shepherded();
    await keepComment(w, "the pressed old one");
    await tell(w);
    for (let i = 0; i < 26; i++) await hear(w, `newer ${i}`);
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("the pressed old one");
    expect(text).toContain("newer 25");
    expect(text).not.toContain("newer 0\n");
  });
});

describe("a kill and its undo keep what came meanwhile", () => {
  test("an unverified comment that came while it was killed is kept, a teammate's goes", async () => {
    const w = await shepherded();
    await changed(w, "killed");
    const stranger = await addComment(w, { author: "Mia", text: "words while killed", external });
    await note(w, { comment_id: stranger, author: MIA });
    await hear(w, "a teammate while killed");
    await changed(w, "rearm");
    expect(((await shepherdRow(w)).kept ?? []).map((k: any) => String(k.comment_id))).toEqual([String(stranger)]);
    await hear(w, "after the undo");
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("a teammate while killed");
    expect(text).not.toContain("words while killed");
  });
});

describe("what already waits is not kept a second time", () => {
  test("a pressed comment after a close and a reopen is sent once, and not named as kept", async () => {
    const w = await shepherded();
    await keepComment(w, "pressed once");
    await tell(w);
    await note(w, { closed: "done" });
    await reopen(w);
    expect((await shepherdRow(w)).kept).toBeUndefined();
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("pressed once");
    expect(text).not.toContain("Kept, not sent");
  });

  test("a person known by email who waited through a kill and its undo still waits, and is not kept", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author: "Mia", text: "a confirmed answer", external });
    await note(w, { comment_id: id, author: { ...MIA, email: "mia@example.test" } });
    await changed(w, "killed");
    await changed(w, "rearm");
    const row = await shepherdRow(w);
    expect(row.waits.map((x: any) => String(x.comment_id))).toEqual([String(id)]);
    expect(row.kept).toBeUndefined();
  });
});

describe("one writer is judged once", () => {
  test("twenty comments of one teammate cost one read of the teammate", async () => {
    const w = await shepherded();
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) ids.push(await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: `c${i}` }));
    const reads = await w.t.run(async (ctx: any) => {
      let n = 0;
      const get = ctx.db.get.bind(ctx.db);
      ctx.db.get = (id: any) => { if (String(id) === String(w.ids.mate)) n++; return get(id); };
      const task = await get(w.ids.task);
      const judge = commentJudge(ctx, task, await get(w.ids.owner));
      for (const id of ids) await judge(await get(id));
      return n;
    });
    expect(reads).toBeLessThanOrEqual(2);
  });
});
