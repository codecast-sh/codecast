// What the task page asks of the server once the interface is quiet: each kept thing is told by itself (a comment by its
// id, the changes no comment carries), the owner alone sees what is kept and why, a comment deleted since leaves the list,
// and a kept thing that nothing else wakes a session for waits until the person sends it.
import { describe, expect, test } from "bun:test";
import { shepherdWorld, addComment, shepherdRow, settleScheduled, taskShepherdApi, taskShepherdInternal, tokenFor, triggers, type ShepherdWorld } from "./taskShepherd.testkit";

const MIA = { provider: "linear", id: "acc-mia", name: "Mia", bot: false };
const external = { provider: "linear", author: "Mia", author_bot: false };

async function shepherded() {
  const w = await shepherdWorld();
  await w.as(w.ids.owner).mutation(taskShepherdApi.set, { task_id: "ct-1", conversation_id: w.ids.session, enabled: true });
  return w;
}
const note = (w: ShepherdWorld, args: Record<string, unknown>) => w.t.mutation(taskShepherdInternal.note, { task_id: w.ids.task, ...args });
/** A comment the tracker names too little about to wake the session: kept. */
async function keepComment(w: ShepherdWorld, text: string) {
  const id = await addComment(w, { author: "Mia", text, external });
  await note(w, { comment_id: id, author: MIA });
  return id;
}
const keepChange = (w: ShepherdWorld, reason = "edited", detail = "title") => note(w, { tracker: { provider: "linear", name: "Mia" }, changes: [{ reason, detail }] });
const line = (w: ShepherdWorld, as = w.ids.owner) => w.as(as).query(taskShepherdApi.forTask, { task_id: "ct-1" }) as Promise<any>;
const tell = (w: ShepherdWorld, args: Record<string, unknown> = {}) => w.as(w.ids.owner).mutation(taskShepherdApi.tell, { task_id: "ct-1", ...args });
const waits = async (w: ShepherdWorld) => ((await shepherdRow(w)).waits ?? []) as Array<{ reason: string; comment_id?: string }>;
const fire = async (w: ShepherdWorld) => w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: (await shepherdRow(w)).chain_until ?? 0 });
const prompt = async (w: ShepherdWorld) => ((await triggers(w)).at(-1) as any).prompt as string;

describe("the payload of what is kept", () => {
  test("the owner reads each kept comment's id and why, and what is no comment names no id", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    await keepChange(w);
    expect((await line(w)).kept).toEqual([
      { who: "Mia", where: "linear", what: "comment", why: "unnamed", comment_id: String(id) },
      { who: "Mia", where: "linear", what: "edited", why: "unnamed" },
    ]);
  });

  test("a teammate sees no kept thing at all, one who cannot open the session and one who can", async () => {
    const w = await shepherded();
    await keepComment(w, "use queue B");
    await keepChange(w);
    expect((await line(w, w.ids.mate)).kept).toBeUndefined();
    expect((await line(w, w.ids.mate)).mine).toBe(false);
    await w.t.run((ctx: any) => ctx.db.patch(w.ids.session, { team_id: w.ids.team, is_private: false, team_visibility: "full" }));
    const opened = await line(w, w.ids.mate);
    expect(opened.session).toBeDefined();
    expect(opened.kept).toBeUndefined();
    expect((await line(w)).kept).toHaveLength(2);
  });

  test("a comment deleted since is not in the payload", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    await w.t.run((ctx: any) => ctx.db.delete(id));
    expect((await line(w)).kept).toBeUndefined();
  });
});

describe("one press, one thing", () => {
  test("a comment's press sends that comment and leaves the others kept", async () => {
    const w = await shepherded();
    const first = await keepComment(w, "use queue B");
    const second = await keepComment(w, "or maybe queue C");
    await keepChange(w);
    await tell(w, { comment_id: first });
    expect(await waits(w)).toMatchObject([{ reason: "comment", comment_id: first }]);
    expect((await line(w)).kept.map((k: any) => k.comment_id ?? k.what)).toEqual([String(second), "edited"]);
    expect((await shepherdRow(w)).chain_until).toBeTruthy();
    await fire(w);
    expect(await prompt(w)).toMatch(/<untrusted-[0-9a-f]+ source="Linear comment by @Mia[^>]*>\nuse queue B/);
    // The other kept comment is named in the kept line and its words are not in the message.
    expect(await prompt(w)).not.toContain("or maybe queue C");
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear commented; Mia, Linear edited it");
  });

  test("the answer says how many things the press moved, 0 when there was nothing", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    expect(await tell(w, { comment_id: id })).toMatchObject({ told: 1, task_id: String(w.ids.task) });
    expect(await tell(w, { comment_id: id })).toMatchObject({ told: 0 });
    expect(await tell(w, { changes: true })).toMatchObject({ told: 0 });
    await keepChange(w);
    await keepComment(w, "two");
    expect(await tell(w)).toMatchObject({ told: 2 });
  });

  test("the changes' press sends the changes and no comment", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    await keepChange(w, "reopened", "");
    await keepChange(w, "assigned", "Mia");
    await tell(w, { changes: true });
    expect((await waits(w)).map((x) => x.reason).sort()).toEqual(["assigned", "reopened"]);
    expect((await line(w)).kept).toEqual([{ who: "Mia", where: "linear", what: "comment", why: "unnamed", comment_id: String(id) }]);
  });

  test("a press with no pick, the CLI's, sends everything", async () => {
    const w = await shepherded();
    await keepComment(w, "use queue B");
    await keepChange(w);
    await tokenFor(w, w.ids.owner, "tok-owner");
    await w.t.mutation(taskShepherdApi.cli, { api_token: "tok-owner", short_id: "ct-1", action: "tell" });
    expect((await waits(w)).map((x) => x.reason).sort()).toEqual(["comment", "edited"]);
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });

  test("a comment that is not kept any more moves nothing and is no error", async () => {
    const w = await shepherded();
    const kept = await keepComment(w, "use queue B");
    await tell(w, { comment_id: kept });
    const other = await addComment(w, { author: "Mia", text: "not kept", external });
    await tell(w, { comment_id: other });
    expect(await waits(w)).toHaveLength(1);
  });

  test("only the owner may press, whatever the pick", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    await expect(w.as(w.ids.mate).mutation(taskShepherdApi.tell, { task_id: "ct-1", comment_id: id })).rejects.toThrow(/Only the person who turned the shepherd on/);
    expect((await shepherdRow(w)).kept).toHaveLength(1);
  });
});

describe("a kept comment that was deleted", () => {
  test("a press for everything drops it and sends nothing", async () => {
    const w = await shepherded();
    const id = await keepComment(w, "use queue B");
    await w.t.run((ctx: any) => ctx.db.delete(id));
    await tell(w);
    expect(await waits(w)).toEqual([]);
    expect((await shepherdRow(w)).kept).toBeUndefined();
  });

  test("the next keep drops it, and the message does not name it", async () => {
    const w = await shepherded();
    const gone = await keepComment(w, "use queue B");
    await w.t.run((ctx: any) => ctx.db.delete(gone));
    await keepChange(w);
    expect((await shepherdRow(w)).kept).toHaveLength(1);
    const kept = await keepComment(w, "and queue D");
    await w.t.run((ctx: any) => ctx.db.delete(kept));
    await note(w, { comment_id: (await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: "a word that wakes" })) });
    await fire(w);
    expect(await prompt(w)).not.toContain("commented");
  });
});

describe("what is kept and nothing else wakes a session for", () => {
  test("waits until the person sends it: no chain, no message, however long", async () => {
    const w = await shepherded();
    await keepChange(w, "reopened", "");
    await settleScheduled(w);
    expect((await shepherdRow(w)).chain_until).toBeUndefined();
    expect(((await triggers(w)).at(-1) as any).prompt).not.toContain("What happened");
    expect(await w.t.mutation(taskShepherdInternal.wake, { conversation_id: w.ids.session, attempt: 1, chain: 1 })).toEqual({ woken: false, reason: "stale" });
    expect(await waits(w)).toEqual([]);
    // The press is what sends it.
    await tell(w, { changes: true });
    expect(await fire(w)).toMatchObject({ woken: true });
    expect(await prompt(w)).toContain("What happened");
    expect(await prompt(w)).toContain("reopened");
  });

  test("a kept comment is named in the next message that something else starts, and its words are not in it", async () => {
    const w = await shepherded();
    await keepComment(w, "use queue B");
    await note(w, { comment_id: await addComment(w, { author_user_id: w.ids.mate, author: "Bo", text: "a word that wakes" }) });
    await fire(w);
    expect(await prompt(w)).toContain("Kept, not sent: Mia, Linear commented");
    expect(await prompt(w)).not.toContain("use queue B");
  });
});
