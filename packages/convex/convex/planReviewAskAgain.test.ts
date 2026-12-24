import { describe, expect, test } from "bun:test";
import { text, world } from "./planReview.testkit";

// Asking again about a plan is judged before anything is written: the plan is found by its file, and a text that waits or
// was approved replaces nothing. A person's words written on the page after the approval are not lost, and the agent is told
// that the page no longer holds the text it was approved with, in the answer and in --check.

type W = Awaited<ReturnType<typeof world>>;
const docOf = async (w: W) => (await w.rows("docs"))[0];
const editPage = async (w: W, content: string) => w.t.run(async (ctx) => ctx.db.patch((await ctx.db.query("docs").first())!._id, { content } as any));

describe("asking again about a text that waits or was approved", () => {
  test("an approved text asked again leaves the person's edit on the page, and says the page moved on", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    await editPage(w, `${text("one")}\nA line the person added on the page.\n`);
    const again = await w.ask(text("one"));
    expect(again).toMatchObject({ state: "approved", existing: true, round: 1, page_edited: true, plan: expect.any(String) });
    expect((await docOf(w)).content).toContain("A line the person added on the page.");
    expect(await w.rounds()).toHaveLength(1);
    expect(await w.check(text("one"))).toMatchObject({ state: "approved", round: 1, page_edited: true });
  });

  test("with no edit on the page it is as before: already approved, nothing changed", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    const before = await w.rows("plan_versions");
    const again = await w.ask(text("one"));
    expect(again).toMatchObject({ state: "approved", existing: true });
    expect(again.page_edited).toBeUndefined();
    expect(await w.rows("plan_versions")).toHaveLength(before.length);
    expect((await w.check(text("one"))).page_edited).toBeUndefined();
  });

  test("a file with no heading is not taken for an edited page: the page holds its title as a heading", async () => {
    const w = await world();
    const bare = "Do one.\n\nCheck one.\n";
    const one = await w.ask(bare);
    await w.answer(w.asAda, one.id, "approve");
    expect((await w.ask(bare)).page_edited).toBeUndefined();
    expect((await w.check(bare)).page_edited).toBeUndefined();
  });

  test("a waiting round asked again writes nothing", async () => {
    const w = await world();
    await w.ask(text("one"));
    const docBefore = await docOf(w);
    const versionsBefore = await w.rows("plan_versions");
    const again = await w.ask(text("one"));
    expect(again).toMatchObject({ state: "waiting", existing: true });
    expect(await docOf(w)).toEqual(docBefore);
    expect(await w.rows("plan_versions")).toEqual(versionsBefore);
  });

  test("a text sent back for changes asked again writes nothing and says to edit it first", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "changes", undefined, [w.note(one.plan_id, 1, "n1", "split it")]);
    const docBefore = await docOf(w);
    const again = await w.ask(text("one"));
    expect(again.error).toContain("asked for changes");
    expect(await docOf(w)).toEqual(docBefore);
  });

  test("an edited file is a new round as ever, and the page is replaced by it", async () => {
    const w = await world();
    const one = await w.ask(text("one"));
    await w.answer(w.asAda, one.id, "approve");
    await editPage(w, `${text("one")}\nA line the person added.\n`);
    const two = await w.ask(text("two"));
    expect(two).toMatchObject({ state: "waiting", round: 2 });
    expect((await docOf(w)).content).toBe(text("two"));
  });
});
