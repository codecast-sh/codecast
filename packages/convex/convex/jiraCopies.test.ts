// What a restriction takes out of the copies of the title, the labels and the comments (issue-sync.md S14): a copy goes whenever it may
// hold what Jira said, whoever's text it looks like, and what a person wrote stays on the task or in the row kept for it.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { restrictedTitle } from "./lib/issueRestricted";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, conversation, deliver, edit, everywhere, flushLog, held, jira, open, push, secret, session, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const PLACEHOLDER = restrictedTitle("ENG-7");
const LONG = "Quarterly layoffs plan: the whole Berlin office and forty people in the Tbilisi support team";

describe("a session started from the task", () => {
  test("a session named after a long title, cut where a session cuts it, takes the placeholder", async () => {
    const { w, a, task } = await held({ summary: LONG });
    const c = await session(w, a, task, { title: LONG.slice(0, 80) });
    tick();
    await w.apply(a.source, secret({ summary: LONG }));
    expect((await conversation(w, c)).title).toBe(PLACEHOLDER);
    expect(await everywhere(w, task._id)).not.toContain("layoffs");
  });

  test("a session still named after a title Jira has changed since keeps no trace of it", async () => {
    const { w, a, task } = await held();
    const c = await session(w, a, task, { title: SECRET, earlier_titles: ["Plan A", SECRET] });
    tick();
    await w.apply(a.source, open({ summary: "Plan B" }));
    tick();
    await w.apply(a.source, secret({ summary: "Plan B" }));
    const now = await conversation(w, c);
    expect(now.title).toBe(PLACEHOLDER);
    expect(await everywhere(w, task._id)).not.toContain(SECRET);
  });

  test("a task a person has retitled since still takes the title of its sessions that came from Jira", async () => {
    const { w, a, task } = await held();
    const c = await session(w, a, task, { title: SECRET });
    await edit(w, a, task._id, "title", "Mine");
    tick();
    await w.apply(a.source, secret());
    expect((await conversation(w, c)).title).toBe(PLACEHOLDER);
    expect((await w.task(task._id)).title).toBe("Mine");
  });

  test("a session named by a person keeps its title, and no session of the task keeps a short title made from the old one", async () => {
    const { w, a, task } = await held();
    const jiraNamed = await session(w, a, task, { title: SECRET, short_title: "layoffs plan" });
    const own = await session(w, a, task, { title: "Working on the plan", short_title: "plan work" });
    tick();
    await w.apply(a.source, secret());
    const [x, y] = [await conversation(w, jiraNamed), await conversation(w, own)];
    expect([x.title, x.short_title, y.title, y.short_title]).toEqual([PLACEHOLDER, undefined, "Working on the plan", undefined]);
  });

  test("a session is found by the task it works (active_task_id) and by the one link that names it first", async () => {
    const { w, a, task } = await held();
    const byWork = await w.t.run(async (ctx: any) => await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: "s-work", agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", active_task_id: task._id, title: SECRET }));
    const byFirst = await w.t.run(async (ctx: any) => {
      const id = await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: "s-first", agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", title: SECRET });
      await ctx.db.patch(task._id, { conversation_ids: [], first_linked_conversation: id });
      return id;
    });
    tick();
    await w.apply(a.source, secret());
    expect([(await conversation(w, byWork)).title, (await conversation(w, byFirst)).title]).toEqual([PLACEHOLDER, PLACEHOLDER]);
  });
});

describe("a person's history row names a label that came from Jira", () => {
  test("a label Jira dropped before the level is not left in the row that shows the label next to a person's", async () => {
    const { w, a, task } = await held({ labels: ["secret-layoffs"] });
    await edit(w, a, task._id, "labels", ["secret-layoffs", "p1"]);
    tick();
    await w.apply(a.source, open({ labels: ["p1"] }));
    tick();
    await w.apply(a.source, secret({ labels: ["p1"] }));
    expect(await everywhere(w, task._id)).not.toContain("secret-layoffs");
    expect((await w.task(task._id)).labels).toEqual(["p1"]);
  });

  test("a label a person took off the task and Jira dropped later is not left in the row either", async () => {
    const { w, a, task } = await held({ labels: ["secret-layoffs"] });
    jira({ summary: SECRET, description: adf("The details"), labels: ["secret-layoffs"] });
    await edit(w, a, task._id, "labels", []);
    await push(w, task._id, ["labels"]);
    tick();
    await w.apply(a.source, open({ labels: ["other"] }));
    tick();
    await w.apply(a.source, secret({ labels: ["other"] }));
    expect(await everywhere(w, task._id)).not.toContain("secret-layoffs");
  });
});

describe("notifications about the task", () => {
  test("every one is replaced once a read wrote the title: the owner's, a follower's and a team member's, whatever it says", async () => {
    const { w, a, task } = await held();
    const bob = await w.person(a, "Bob", "bob@example.com");
    // A follower who is no member of the team (a guest, or one who left): only the subscription reaches them.
    const carol = await w.t.run(async (ctx: any) => await ctx.db.insert("users", { name: "Carol", email: "carol@example.com" }));
    await w.t.run(async (ctx: any) => {
      const note = (who: any, message: string) => ctx.db.insert("notifications", { recipient_user_id: who, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message, read: false, created_at: NOW });
      await ctx.db.insert("entity_subscriptions", { user_id: carol, entity_type: "task", entity_id: String(task._id), reason: "watching", created_at: NOW } as any);
      await note(a.user, `assigned you to ct-1: ${SECRET}`);
      await note(bob, "assigned you to ct-1: Quarterly");
      await note(carol, `assigned you to ct-1: ${SECRET}`);
    });
    await edit(w, a, task._id, "title", "Quarterly");
    tick();
    await w.apply(a.source, secret());
    const messages = ((await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[]).map((n) => n.message);
    expect(messages).toEqual([PLACEHOLDER, PLACEHOLDER, PLACEHOLDER]);
  });

  test("a task with no team of its own reaches the members of its source's team", async () => {
    const { w, a, task } = await held();
    const bob = await w.person(a, "Bob", "bob@example.com");
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(task._id, { team_id: undefined });
      await ctx.db.insert("notifications", { recipient_user_id: bob, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message: `assigned you to ct-1: ${SECRET}`, read: false, created_at: NOW });
    });
    tick();
    await w.apply(a.source, secret());
    expect(await everywhere(w, task._id)).not.toContain(SECRET);
  });
});

describe("what is scheduled or delivered around a level", () => {
  test("a feed row scheduled before the level and run after it holds the placeholder, not the title", async () => {
    const { w, a, task } = await held();
    await settle();
    tick();
    let jobs: any[] = [];
    await holding(async () => {
      await w.apply(a.source, open({ summary: "Berlin closes" }));
      await w.apply(a.source, secret({ summary: "Berlin closes", updated: jt(Date.now() + 5) }));
    });
    jobs = (await w.scheduled()).filter((x) => x.name.includes("externalEvents") && x.args[0].title === "Berlin closes");
    expect(jobs).toHaveLength(1);
    await w.t.mutation((internal as any).externalEvents.record, jobs[0].args[0]);
    expect(await everywhere(w, task._id)).not.toContain("Berlin closes");
  });

  test("a comment delivery that finds the level lifted reads the issue whole, so the next level takes the comment out", async () => {
    const { w, a, task, row } = await held();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL });
    tick();
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    expect((await row()).external.restricted).toBe(true);
    tick();
    delete j.f.security;
    j.f.updated = jt(Date.now());
    j.f.comment = { comments: [{ id: "900", author: { displayName: "Bob" }, body: adf("Berlin is closing"), created: jt(Date.now()) }], total: 1, startAt: 0, maxResults: 100 };
    await deliver(w, a, "comment_created", { comment_id: "900" });
    await settle();
    expect((await row()).external.restricted).toBeUndefined();
    tick();
    j.f.security = LEVEL;
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    await settle();
    expect((await row()).external.restricted).toBe(true);
    await flushLog(w);
    const all = await everywhere(w, task._id);
    expect(all).not.toContain("Berlin is closing");
    expect(all).not.toContain(SECRET);
  });
});
