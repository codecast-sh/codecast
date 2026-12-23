// What a restriction leaves behind, and what a lift brings back (issue-sync.md S14): the fields once pushed from here, the labels a
// person put next to Jira's, the text a person wrote, and what was waiting to be pushed.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { restrictedTitle } from "./lib/issueRestricted";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { SECRET, expectNowhere, held, jira, open, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

describe("a field once pushed from here comes back when the level is lifted, and the next edit leaves Jira's values alone", () => {
  test("title, labels and description: push, Jira changes, read, restrict, lift, read, then a local edit of each", async () => {
    const { w, a, task, row } = await held({ summary: "Old", labels: ["a"], description: adf("Old text") });
    const j = jira({ summary: "Old", description: adf("Old text"), labels: ["a"] });
    await w.patch(task._id, { title: "Renamed", labels: ["a", "b"], description: "Mine" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title", "labels", "description"] });
    expect([j.f.summary, [...j.f.labels].sort()]).toEqual(["Renamed", ["a", "b"]]);

    tick();
    const now = { summary: SECRET, labels: ["a", "b", "hr"], description: adf("Jira text") };
    j.f = { ...j.f, ...now, updated: jt(Date.now()) };
    await w.apply(a.source, open(now));
    expect([(await row()).title, (await row()).description, (await row()).labels]).toEqual([SECRET, "Jira text", ["a", "b", "hr"]]);
    tick();
    await w.apply(a.source, secret(now));
    const hidden = await row();
    expect([hidden.title, hidden.description ?? "", hidden.labels]).toEqual([restrictedTitle("ENG-7"), "", ["b"]]);
    for (let i = 0; i < 2; i++) { tick(); await w.apply(a.source, open(now)); }
    const back = await row();
    expect([back.title, back.description, back.labels, back.external.restricted]).toEqual([SECRET, "Jira text", ["a", "b", "hr"], undefined]);

    // Each edit after the lift sends that field and nothing else: no label of Jira's is taken off.
    await w.patch(task._id, { labels: ["a", "b", "hr", "p2"] });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["labels"] });
    expect(j.puts.at(-1)).toEqual({ fields: {}, update: { labels: [{ add: "p2" }] } });
    await w.patch(task._id, { title: "Mine again" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    await w.patch(task._id, { description: "Mine too" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["description"] });
    expect([j.f.summary, [...j.f.labels].sort()]).toEqual(["Mine again", ["a", "b", "hr", "p2"]]);
    expect(JSON.stringify(j.f.description)).toContain("Mine too");
  });
});

describe("labels are judged one by one", () => {
  test("a label put on here stays when one is added to a restricted task, and none of Jira's is left anywhere, the record included", async () => {
    const { w, a, task, row } = await held({ labels: ["layoffs-2027"] });
    await w.patch(task._id, { labels: ["layoffs-2027", "mine"] });
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "updated", field: "labels", old_value: "layoffs-2027", new_value: "layoffs-2027, mine", created_at: NOW }); });
    tick();
    await w.apply(a.source, secret({ labels: ["layoffs-2027"] }));
    expect((await row()).labels).toEqual(["mine"]);
    await expectNowhere(w, task._id, ["layoffs-2027"]);
    const rows = (await w.history()).filter((h) => h.field === "labels");
    expect(rows.map((h) => [h.old_value, h.new_value])).toEqual([["", "mine"]]);
  });

  test("what each read added goes, whenever it was added, and what was on the task before the read or was pushed from here stays", async () => {
    const { w, a, task, row } = await held({ labels: ["x"] });
    const j = jira({ summary: SECRET, labels: ["x"] });
    await w.patch(task._id, { labels: ["x", "p1"] });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["labels"] });
    tick();
    await w.apply(a.source, open({ labels: ["x", "p1", "y"] }));
    tick();
    await w.apply(a.source, open({ labels: ["x", "p1", "y", "z"] }));
    expect((await row()).labels).toEqual(["x", "p1", "y", "z"]);
    tick();
    await w.apply(a.source, secret({ labels: ["x", "p1", "y", "z"] }));
    expect((await row()).labels).toEqual(["p1"]);
    await expectNowhere(w, task._id, ['"x"', '"y"', '"z"', " x ", "y z"]);
    expect(j.puts.length).toBe(1);
  });

  test("a label a person kept next to Jira's is replaced at the lift, kept in the history, and never pushed", async () => {
    const { w, a, task, row } = await held({ labels: ["hr"] });
    const j = jira({ summary: SECRET, labels: ["hr", "new-in-jira"] });
    await w.patch(task._id, { labels: ["hr", "mine"] });
    tick();
    await w.apply(a.source, secret({ labels: ["hr", "new-in-jira"] }));
    expect((await row()).labels).toEqual(["mine"]);
    tick();
    await w.apply(a.source, open({ labels: ["hr", "new-in-jira"] }));
    await settle();
    expect([...(await row()).labels].sort()).toEqual(["hr", "new-in-jira"]);
    expect(j.puts).toEqual([]);
    expect([...j.f.labels].sort()).toEqual(["hr", "new-in-jira"]);
    const rows = (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync" && h.field === "labels");
    expect(rows.map((h: any) => h.old_value)).toEqual(["mine"]);
  });
});

describe("what a restriction leaves of the title", () => {
  test("the short name made from it goes, and a name made for a title the task no longer holds is not stored", async () => {
    const { w, a, task, row } = await held();
    await w.t.mutation((internal as any).titleGeneration.setShortTitle, { id: task._id, short_title: "Layoffs plan" });
    tick();
    await w.apply(a.source, secret());
    expect((await row()).short_title).toBeUndefined();
    await w.t.mutation((internal as any).titleGeneration.setShortTitle, { id: task._id, short_title: "Layoffs plan", named: { title: SECRET, context: "The details" } });
    expect((await row()).short_title).toBeUndefined();
    await w.t.mutation((internal as any).titleGeneration.setShortTitle, { id: task._id, short_title: "Restricted", named: { title: restrictedTitle("ENG-7") } });
    expect((await row()).short_title).toBe("Restricted");
  });

  test("a session started from the task that still holds the title takes the placeholder, and one with its own name keeps it", async () => {
    const { w, a, task, row } = await held();
    const [same, own] = await w.t.run(async (ctx: any) => {
      const mk = (title: string, session_id: string) => ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id, agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full", title, earlier_titles: [SECRET] });
      const ids = [await mk(SECRET, "s1"), await mk("Working on the plan", "s2")];
      await ctx.db.patch(task._id, { conversation_ids: ids, first_linked_conversation: ids[0] });
      return ids;
    });
    tick();
    await w.apply(a.source, secret());
    const titles = await w.t.run(async (ctx: any) => [await ctx.db.get(same), await ctx.db.get(own)]);
    expect(titles.map((c: any) => c.title)).toEqual([restrictedTitle("ENG-7"), "Working on the plan"]);
    expect(JSON.stringify(titles[0])).not.toContain(SECRET);
    expect((await row()).title).toBe(restrictedTitle("ENG-7"));
  });

  test("every notification about the task is replaced once a read wrote its title, whatever it says", async () => {
    const { w, a, task } = await held();
    await w.t.run(async (ctx: any) => {
      const note = (message: string) => ctx.db.insert("notifications", { recipient_user_id: a.user, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message, read: false, created_at: NOW });
      await note(`assigned you to ct-1: ${SECRET}`);
      await note("assigned you to ct-1: My own name");
    });
    await w.patch(task._id, { title: "My own name" });
    tick();
    await w.apply(a.source, secret());
    const messages = ((await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[]).map((n) => n.message).sort();
    expect(messages).toEqual(["ENG-7 (restricted in Jira)", "ENG-7 (restricted in Jira)"]);
  });
});
