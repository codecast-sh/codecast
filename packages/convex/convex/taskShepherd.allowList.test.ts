// A message carries a comment's words only when the author rule lets them go at the time it is built, and what was
// kept survives a close and a reopen. Nothing that was never judged goes out by default.
import { describe, expect, test } from "bun:test";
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
const line = (w: ShepherdWorld) => w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" }) as Promise<any>;
const reopen = (w: ShepherdWorld) => note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "reopened" }] });
/** A comment nobody judged: it reached the task and no note ever saw it. */
const unjudged = (w: ShepherdWorld, text: string, fields: Record<string, unknown> = { external }) => addComment(w, { author: "Mia", text, ...fields });
async function keepComment(w: ShepherdWorld, text: string) {
  const id = await unjudged(w, text);
  await note(w, { comment_id: id, author: MIA });
  return id;
}
/** A teammate's comment: it wakes the session. */
async function hear(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text });
  await note(w, { comment_id: id });
  return id;
}

describe("a message carries only the comments the author rule lets go", () => {
  test("a comment nobody judged is counted in one line and its words stay out, a teammate's goes", async () => {
    const w = await shepherded();
    await unjudged(w, "words of a stranger");
    await hear(w, "words of a teammate");
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("words of a teammate");
    expect(text).not.toContain("words of a stranger");
    expect(text).toContain("1 more comment is on the task and was not sent.");
    expect(text).not.toContain("Mia");
  });

  test("eleven unnamed comments and then a trusted one: none of the eleven goes, the kept line names ten and the count says one", async () => {
    const w = await shepherded();
    for (let i = 0; i < 11; i++) await keepComment(w, `unnamed number ${i}`);
    expect((await shepherdRow(w)).kept).toHaveLength(10);
    await hear(w, "wakes it");
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("wakes it");
    for (let i = 0; i < 11; i++) expect(text).not.toContain(`unnamed number ${i}`);
    expect(text).toContain("1 more comment is on the task and was not sent.");
    expect(text).toContain("Kept, not sent:");
    expect(text).toMatch(/Ask the person\.\n/);
    expect(text).not.toContain("read the task");
  });

  test("an owner with no linked GitHub account: their own comment from GitHub does not come back as somebody else's", async () => {
    const w = await shepherded();
    await unjudged(w, "the owner's own words", { author: "ada-gh", external: { provider: "github", author: "ada-gh", author_login: "ada-gh", author_role: "OWNER", author_bot: false } });
    await hear(w, "wakes it");
    await fire(w);
    const text = await prompt(w);
    expect(text).not.toContain("the owner's own words");
    expect(text).toContain("1 more comment is on the task and was not sent.");
  });

  test("an owner with a linked GitHub account: a member's comment goes, a stranger's is counted, the owner's own is nothing", async () => {
    const w = await shepherded();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.owner, { github_username: "ada-gh" }));
    const gh = (login: string, role: string) => ({ author: login, external: { provider: "github", author: login, author_login: login, author_role: role, author_bot: false } });
    await unjudged(w, "words of a member", gh("mem-gh", "MEMBER"));
    await unjudged(w, "words of a passer-by", gh("pass-gh", "NONE"));
    await unjudged(w, "words of the owner", gh("ada-gh", "OWNER"));
    await hear(w, "wakes it");
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("words of a member");
    expect(text).not.toContain("words of a passer-by");
    expect(text).not.toContain("words of the owner");
    expect(text).toContain("1 more comment is on the task and was not sent.");
  });

  test("a bot's comment goes as it did, and a person's comment written in codecast goes", async () => {
    const w = await shepherded();
    await unjudged(w, "a build bot says so", { external: { provider: "github", author: "ci[bot]", author_login: "ci[bot]", author_bot: true } });
    await hear(w, "wakes it");
    await fire(w);
    expect(await prompt(w)).toContain("a build bot says so");
  });
});

describe("what was kept survives a close and a reopen", () => {
  test("kept, closed, reopened: the words stay out of the message and the button is back", async () => {
    const w = await shepherded();
    const kept = await keepComment(w, "kept before the close");
    await note(w, { closed: "done" });
    // Off: the row holds it for the reopen, and the line draws none of it.
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    expect((await shepherdRow(w)).kept).toHaveLength(1);
    expect((await line(w)).kept).toBeUndefined();
    await reopen(w);
    expect((await line(w)).kept.map((k: any) => k.comment_id)).toEqual([String(kept)]);
    await fire(w);
    const text = await prompt(w);
    expect(text).not.toContain("kept before the close");
    expect(text).toContain("Kept, not sent: Mia, Linear commented");
  });

  test("an unverified comment that came during the close is kept on the reopen, a teammate's comment in the same gap goes", async () => {
    const w = await shepherded();
    await note(w, { closed: "done" });
    const stranger = await unjudged(w, "words while closed");
    await note(w, { comment_id: stranger, author: MIA });
    await hear(w, "a teammate while closed");
    await reopen(w);
    expect(((await shepherdRow(w)).kept ?? []).map((k: any) => String(k.comment_id))).toEqual([String(stranger)]);
    await fire(w);
    const text = await prompt(w);
    expect(text).toContain("a teammate while closed");
    expect(text).not.toContain("words while closed");
    expect(text).toContain("Kept, not sent: Mia, Linear commented");
    expect(text).not.toContain("more comment");
  });

  test("a task that is done before the next wake goes off with its kept list, and the reopen brings it back", async () => {
    const w = await shepherded();
    await keepComment(w, "kept before a quiet close");
    await hear(w, "wakes it");
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "done" }));
    await fire(w);
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    expect((await shepherdRow(w)).kept).toHaveLength(1);
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { status: "open" }));
    await reopen(w);
    expect((await line(w)).kept).toHaveLength(1);
  });

  test("turned off by the person, the kept list goes, as before", async () => {
    const w = await shepherded();
    await keepComment(w, "kept before the off");
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });
});
