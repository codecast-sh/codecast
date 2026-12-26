// Edges of the cleaning of a restricted task: titles Jira once had, the notification step across a change of team, labels with a space (issue-sync.md S14).
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";
import { SECRET, edit, expectNowhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";
import { sweepRestricted } from "./lib/issueRestricted";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });


test("a title a person put back to an earlier title of Jira's goes with the level", async () => {
  const { w, a, task, row } = await held();
  tick();
  await w.apply(a.source, open({ summary: "Plan B" }));
  await edit(w, a, task._id, "title", SECRET);
  tick();
  await w.apply(a.source, secret({ summary: "Plan B" }));
  expect((await row()).title).not.toBe(SECRET);
});

test("a member who leaves between two steps does not shield another person's notification", async () => {
  const { w, a, task } = await held();
  const people: any[] = [];
  for (let i = 0; i < 13; i++) people.push(await w.person(a, `P${i}`, `p${i}@example.com`));
  tick();
  await w.apply(a.source, secret());
  await w.t.run(async (ctx: any) => {
    for (const who of people) await ctx.db.insert("notifications", { recipient_user_id: who, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message: SECRET, read: false, created_at: NOW });
  });
  let state: any = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), { stage: "notifications", title: true }));
  const first = [...people].map(String).sort()[0];
  await w.t.run(async (ctx: any) => { for (const m of await ctx.db.query("team_memberships").collect()) if (String(m.user_id) === first) await ctx.db.delete(m._id); });
  while (state) state = await w.t.run(async (ctx: any) => await sweepRestricted(ctx, await ctx.db.get(task._id), state));
  const left = await w.t.run(async (ctx: any) => (await ctx.db.query("notifications").collect()).filter((n: any) => n.message === SECRET).length);
  expect(left).toBe(0);
});

test("a person's label with a space stays theirs after Jira spells it", async () => {
  const { w, a, task, row } = await held({ labels: [] });
  tick();
  const j = jira({ summary: SECRET, description: adf("The details"), labels: [] });
  await edit(w, a, task._id, "labels", ["needs review"]);
  await push(w, task._id, ["labels"]);
  tick();
  await w.apply(a.source, open({ labels: [...j.f.labels, "x"] }));
  tick();
  await w.apply(a.source, secret({ labels: [...j.f.labels, "x"] }));
  expect((await row()).labels).toEqual(["needs-review"]);
});

const history = async (w: any, id: any, field: string) => (await w.t.run(async (ctx: any) => (await ctx.db.query("task_history").collect()).filter((h: any) => h.task_id === id && h.field === field))) as any[];

test("a title a person changed and put back leaves Jira's text in no history row, in either value", async () => {
  const { w, a, task, row } = await held();
  tick();
  await edit(w, a, task._id, "title", "Mine");
  tick();
  await edit(w, a, task._id, "title", SECRET);
  tick();
  await edit(w, a, task._id, "title", "Mine again");
  tick();
  await w.apply(a.source, secret());
  await expectNowhere(w, task._id, [SECRET]);
  const rows = await history(w, task._id, "title");
  expect(rows.some((h) => h.new_value === "Mine" || h.new_value === "Mine again")).toBe(true);
  expect(rows.every((h) => h.old_value !== SECRET && h.new_value !== SECRET)).toBe(true);
  expect((await row()).title).toBe("Mine again");
});

test("an earlier description of Jira's that a person put back goes from the task and from the history", async () => {
  const { w, a, task, row } = await held({ description: adf("First draft of the plan") });
  tick();
  await w.apply(a.source, open({ description: adf("Second draft of the plan") }));
  tick();
  await edit(w, a, task._id, "description", "Mine");
  tick();
  await edit(w, a, task._id, "description", "First draft of the plan");
  tick();
  await w.apply(a.source, secret({ description: adf("Second draft of the plan") }));
  await expectNowhere(w, task._id, ["First draft of the plan", "Second draft of the plan"]);
  expect((await row()).description ?? "").toBe("");
});

test("a text a person changed by one letter is the person's, in the task and in the history", async () => {
  const { w, a, task, row } = await held();
  tick();
  await edit(w, a, task._id, "description", "The details!");
  tick();
  await edit(w, a, task._id, "title", `${SECRET}!`);
  tick();
  await w.apply(a.source, secret());
  expect([(await row()).title, (await row()).description]).toEqual([`${SECRET}!`, "The details!"]);
  expect((await history(w, task._id, "title")).some((h) => h.new_value === `${SECRET}!`)).toBe(true);
});

test("past the bound of what is remembered a field's text is taken for Jira's, the oldest one included", async () => {
  // A title of more than 80 characters is two digests (it, and as a session cuts it): 105 of them go past the 200 that are kept.
  const title = (i: number) => `No ${i} ${"Plan ".repeat(18)}`;
  const { w, a, task, row } = await held({ summary: title(0) });
  for (let i = 1; i <= 105; i++) { tick(); await w.apply(a.source, open({ summary: title(i) })); }
  tick();
  await edit(w, a, task._id, "title", title(0));
  tick();
  await w.apply(a.source, secret({ summary: title(105) }));
  await expectNowhere(w, task._id, [title(0) + '"', title(105)]);
  expect((await row()).title).toContain("restricted in Jira");
  expect((await row()).external.from_jira.titles_over).toBe("1");
});
