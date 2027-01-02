// What wakes the shepherd and what does not: the rule of lib/prWakeAuthor applied to a task.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, addComment, shepherdRow, taskShepherdApi, taskShepherdInternal, type ShepherdWorld } from "./taskShepherd.testkit";

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  // The shepherd starts counting from now: what was written a moment before is not news.
  await w.t.run((ctx: any) => ctx.db.patch(w.ids.task, { updated_at: Date.now() }));
  return w;
}

const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
const waits = async (w: ShepherdWorld) => ((await shepherdRow(w)).waits ?? []) as Array<{ reason: string; detail?: string }>;

describe("a comment written in codecast", () => {
  test("a teammate's comment wakes it", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: "Use the second queue" });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 1 });
    expect(await waits(w)).toMatchObject([{ reason: "comment", detail: "Bo" }]);
  });

  test("the owner's own comment wakes nothing", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.owner });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("a comment written from a session wakes nothing, the shepherd's own or another agent's", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.mate, conversation_id: w.ids.otherSession });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("a bot wakes nothing", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.bot });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("a person who cannot open the task wakes nothing", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.stranger });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("a comment told to the session directly is not told again", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.mate, delivered_to_conversation_id: w.ids.session });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("the same comment twice waits once", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author_user_id: w.ids.mate });
    await note(w, { comment_id: id });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
    expect((await waits(w)).length).toBe(1);
  });

  test("a comment that reached us before the shepherd was turned on is not news, whatever its own date says", async () => {
    const w = await shepherdWorld();
    const id = await addComment(w, { author_user_id: w.ids.mate, created_at: Date.now() + 3_600_000 });
    await new Promise((r) => setTimeout(r, 5));
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
  });

  test("a task nobody shepherds records nothing", async () => {
    const w = await shepherdWorld();
    const id = await addComment(w, { author_user_id: w.ids.mate });
    expect(await note(w, { comment_id: id })).toEqual({ waits: 0 });
    expect(await shepherdRow(w)).toBeNull();
  });
});

describe("a comment that came from a tracker", () => {
  const from = (who: Record<string, unknown>) => ({ provider: "github", ...who });
  const wake = async (who: Record<string, unknown>, ownerLogin: string | null = "ada-gh") => {
    const w = await shepherded();
    if (ownerLogin) await w.t.run((ctx: any) => ctx.db.patch(w.ids.owner, { github_username: ownerLogin }));
    const id = await addComment(w, { author: "octo", text: "from github" });
    return { w, got: await note(w, { comment_id: id, author: from(who) }) };
  };

  test("a GitHub collaborator wakes it", async () => {
    expect((await wake({ id: "11", login: "octo", role: "COLLABORATOR", bot: false })).got).toEqual({ waits: 1 });
  });

  test("a GitHub stranger or a first timer does not wake it and is kept, a bot does not and is not", async () => {
    expect((await wake({ id: "12", login: "rando", role: "NONE", bot: false })).got).toEqual({ waits: 0, kept: 1 });
    expect((await wake({ id: "13", login: "newbie", role: "FIRST_TIME_CONTRIBUTOR", bot: false })).got).toEqual({ waits: 0, kept: 1 });
    const bot = await wake({ id: "14", login: "ci-bot", role: "MEMBER", bot: true });
    expect(bot.got).toEqual({ waits: 0 });
    expect((await shepherdRow(bot.w)).kept ?? []).toEqual([]);
  });

  test("an owner with no linked GitHub account is woken only by a linked teammate who has signed in", async () => {
    expect((await wake({ id: "16", login: "octo", role: "COLLABORATOR", bot: false }, null)).got).toEqual({ waits: 0, kept: 1 });
    const w = await shepherded();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.mate, { github_username: "bo-gh" }));
    const says = async () => note(w, { comment_id: await addComment(w, { author: "bo-gh" }), author: from({ id: "17", login: "bo-gh", role: "CONTRIBUTOR", bot: false }) });
    // An organization import made this member: it may be the owner's own GitHub account.
    expect(await says()).toEqual({ waits: 0, kept: 1 });
    await w.t.run((ctx: any) => ctx.db.insert("authAccounts", { userId: w.ids.mate, provider: "github", providerAccountId: "17" }));
    expect(await says()).toEqual({ waits: 1 });
  });

  test("the owner's own GitHub account does not", async () => {
    expect((await wake({ id: "15", login: "ada-gh", role: "OWNER", bot: false }, "ada-gh")).got).toEqual({ waits: 0 });
  });

  test("a Linear or Kaneo comment that names nobody is kept on the row, short, with who and where on the line", async () => {
    for (const provider of ["linear", "kaneo"]) {
      const w = await shepherded();
      const id = await addComment(w, { author: "Mia" });
      expect(await note(w, { comment_id: id, author: { provider, id: "u1", name: "Mia", bot: false } })).toEqual({ waits: 0, kept: 1 });
      expect((await shepherdRow(w)).kept).toMatchObject([{ why: "unnamed", where: provider, who: "Mia", comment_id: id }]);
      const line = await w.as(w.ids.owner).query(taskShepherdApi.forTask, { task_id: "ct-1" });
      expect(line.kept).toEqual([{ who: "Mia", where: provider, what: "comment", why: "unnamed", comment_id: String(id) }]);
      // Kept is not a wake: nothing waits, and no chain starts.
      expect((await shepherdRow(w)).waits ?? []).toEqual([]);
      expect((await shepherdRow(w)).chain_until).toBeUndefined();
    }
  });

  test("kept is a small list, capped, oldest dropped, one entry per comment", async () => {
    const w = await shepherded();
    for (let i = 0; i < 12; i++) {
      const id = await addComment(w, { author: `P${i}` });
      await note(w, { comment_id: id, author: { provider: "kaneo", id: `u${i}`, name: `P${i}`, bot: false } });
    }
    const kept = (await shepherdRow(w)).kept as Array<{ who: string }>;
    expect(kept.length).toBe(10);
    expect(kept[0].who).toBe("P2");
  });

  test("a Linear comment from a teammate known by email wakes it, one from the owner's email does not", async () => {
    const w = await shepherded();
    const a = await addComment(w, { author: "Bo" });
    expect(await note(w, { comment_id: a, author: { provider: "linear", id: "u2", email: "bo@example.test", bot: false } })).toEqual({ waits: 1 });
    const b = await addComment(w, { author: "Ada" });
    expect(await note(w, { comment_id: b, author: { provider: "linear", id: "u3", email: "ada@example.test", bot: false } })).toEqual({ waits: 0 });
  });

  test("a Linear bot does not wake it", async () => {
    const w = await shepherded();
    const id = await addComment(w, { author: "Bot" });
    expect(await note(w, { comment_id: id, author: { provider: "linear", id: "u4", email: "bo@example.test", bot: true } })).toEqual({ waits: 0 });
  });

  test("an account is never learned as the owner's voice: a Kaneo account that cannot be told from the owner is kept, not dropped", async () => {
    const w = await shepherded();
    const echo = await addComment(w, { author: "Ada" });
    expect(await note(w, { comment_id: echo, author: { provider: "kaneo", id: "pushing-account", bot: false } })).toEqual({ waits: 0, kept: 1 });
    expect(await shepherdRow(w)).not.toHaveProperty("own_ids");
  });
});

describe("a change of the task", () => {
  test("a teammate reopening, retitling or handing it over wakes it", async () => {
    const w = await shepherded();
    const by = { user_id: w.ids.mate };
    await note(w, { by, changes: [{ reason: "edited", detail: "title" }] });
    await note(w, { by, changes: [{ reason: "assigned", detail: String(w.ids.mate) }] });
    expect((await waits(w)).map((x) => x.reason)).toEqual(["edited", "assigned"]);
    expect((await waits(w))[1].detail).toBe("Bo");
  });

  test("the owner's own change, any session's, or an agent's wakes nothing", async () => {
    const w = await shepherded();
    expect(await note(w, { by: { user_id: w.ids.owner }, changes: [{ reason: "edited" }] })).toEqual({ waits: 0 });
    expect(await note(w, { by: { user_id: w.ids.mate, conversation_id: w.ids.session }, changes: [{ reason: "edited" }] })).toEqual({ waits: 0 });
    // Another person's agent in another session is an agent's change too, whoever's it is.
    expect(await note(w, { by: { user_id: w.ids.mate, conversation_id: w.ids.otherSession }, changes: [{ reason: "edited" }] })).toEqual({ waits: 0 });
    expect(await note(w, { by: { user_id: w.ids.mate, agent: true }, changes: [{ reason: "edited" }] })).toEqual({ waits: 0 });
  });

  test("a tracker that names nobody keeps the change, a named bot or the owner's own login drops it, a maintainer wakes it", async () => {
    const w = await shepherded();
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.owner, { github_username: "ada-gh" }));
    expect(await note(w, { tracker: { provider: "linear" }, changes: [{ reason: "edited", detail: "title" }] })).toEqual({ waits: 0, kept: 1 });
    expect(await note(w, { tracker: { provider: "github" }, changes: [{ reason: "edited", detail: "description" }] })).toEqual({ waits: 0, kept: 1 });
    expect(await note(w, { tracker: { provider: "linear", name: "Robo", bot: true }, changes: [{ reason: "assigned", detail: "x" }] })).toEqual({ waits: 0 });
    expect(await note(w, { tracker: { provider: "github", login: "ada-gh", name: "ada-gh", role: "COLLABORATOR", bot: false }, changes: [{ reason: "edited" }] })).toEqual({ waits: 0 });
    expect((await waits(w)).length).toBe(0);
    expect((await shepherdRow(w)).kept).toMatchObject([{ why: "unnamed", where: "linear", reason: "edited", detail: "title" }, { why: "role", where: "github", reason: "edited", detail: "description" }]);
    expect(await note(w, { tracker: { provider: "github", login: "maint", name: "maint", role: "COLLABORATOR", bot: false }, changes: [{ reason: "edited", detail: "title" }] })).toEqual({ waits: 1 });
  });

  test("the last blocker finishing wakes it with no actor", async () => {
    const w = await shepherded();
    expect(await note(w, { changes: [{ reason: "unblocked", detail: "ct-9 done" }] })).toEqual({ waits: 1 });
  });

  test("a change with no reason of ours (a label, a priority) is not one", async () => {
    const w = await shepherded();
    expect(await note(w, { by: { user_id: w.ids.mate }, changes: [] })).toEqual({ waits: 0 });
  });
});

describe("lifetime", () => {
  test("done releases it, a reopen brings it back and wakes", async () => {
    const w = await shepherded();
    await note(w, { closed: "done" });
    expect(await shepherdRow(w)).toMatchObject({ enabled: false, off_reason: "done" });
    expect(await note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "reopened" }] })).toEqual({ waits: 1 });
    expect(await shepherdRow(w)).toMatchObject({ enabled: true });
  });

  test("turned off by a person, a reopen does not bring it back", async () => {
    const w = await shepherded();
    await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", enabled: false });
    expect(await note(w, { by: { user_id: w.ids.mate }, changes: [{ reason: "reopened" }] })).toEqual({ waits: 0 });
    expect((await shepherdRow(w)).enabled).toBe(false);
  });
});
