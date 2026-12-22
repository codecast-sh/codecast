// Every order of a task filed in another workspace ("away"), a security level ("level"), the task back ("back") and the level gone ("lift"),
// with a person's edit, label removal or comment made at each point between them (issue-sync.md S5, S14). Whichever order, nothing goes to
// Jira before the task is both back and lifted, and once it is, the edit is there once and the task keeps it. A comment written while the
// task was away is a note of that workspace and never goes.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { adf } from "./lib/issueProviders/jira.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { SECRET, deliver, edit, held, jira, push, secret, tick } from "./jiraLift.testkit";
import { patchTask } from "./lib/taskWrite";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const TODO = { id: "1", name: "To Do", statusCategory: { key: "new" } };
const LEVEL = { id: "1", name: "Staff only" };

const FIELDS = {
  title: { value: "Typed", jira: (f: any) => f.summary, done: "Typed" },
  status: { value: "in_progress", jira: (f: any) => f.status?.name, done: "In Progress" },
  labels: { value: ["mine"], jira: (f: any) => (f.labels ?? []).join(), done: "mine" },
  description: { value: "Words", jira: (f: any) => JSON.stringify(f.description), done: "Words" },
  "a label taken off": { value: ["hr"], field: "labels", jira: (f: any) => (f.labels ?? []).join(), done: "hr", start: { labels: ["hr", "pay"] }, exact: true },
} as const;

const STARTS = [["away", "level"], ["level", "away"]] as const;
const ENDS = [["back", "lift"], ["lift", "back"]] as const;

for (const via of ["a task edit", "a push"] as const) for (const start of STARTS) for (const end of ENDS) for (const name of Object.keys(FIELDS) as (keyof typeof FIELDS)[]) for (const when of [1, 2, 3] as const) {
  test(`${name} edited by ${via} after step ${when} of ${[...start, ...end].join(", ")}`, async () => {
    const spec: any = FIELDS[name];
    const field: string = spec.field ?? name;
    const { w, a, task, row } = await held(spec.start ?? {});
    tick();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: spec.start?.labels ?? ["hr"], status: TODO });
    const before = spec.jira(j.f);
    const step: Record<string, () => Promise<unknown>> = {
      away: () => w.patch(task._id, { workspace: `user:${a.user}` }),
      back: async () => { await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); },
      level: async () => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); },
      lift: async () => { tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); },
    };
    const order = [...start, ...end];
    const make = async () => {
      if (via === "a push") { await edit(w, a, task._id, field, spec.value); await push(w, task._id, [field]); return; }
      await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { [field]: spec.value }); });
      await settle();
    };
    for (let i = 0; i < 3; i++) {
      await step[order[i]]();
      if (when === i + 1) await make();
    }
    expect({ jira: spec.jira(j.f), puts: j.puts.length }).toEqual({ jira: before, puts: 0 });
    await step[order[3]]();
    tick();
    await deliver(w, a);
    await settle();
    spec.exact ? expect(spec.jira(j.f)).toBe(spec.done) : expect(String(spec.jira(j.f))).toContain(spec.done);
    expect(j.puts.length).toBe(name === "status" ? 0 : 1);
    expect((await row()).external.held_fields).toBeUndefined();
    const here: any = await row();
    expect(field === "labels" ? here.labels.join() : here[field]).toBe(field === "labels" ? spec.value.join() : spec.value);
  });
}

/** What goes out to Jira that is not a read, and a comment is answered. */
function sends() {
  const inner = globalThis.fetch;
  const out: string[] = [];
  globalThis.fetch = ((input: any, init: any) => {
    const method = init?.method ?? "GET";
    if (method === "GET") return inner(input, init);
    out.push(String(input));
    if (method === "POST" && String(input).endsWith("/comment")) return Promise.resolve(new Response(JSON.stringify({ id: "77" }), { status: 201 }));
    return inner(input, init);
  }) as typeof fetch;
  return out;
}

for (const start of STARTS) for (const end of ENDS) for (const when of [1, 2, 3] as const) {
  test(`a comment written after step ${when} of ${[...start, ...end].join(", ")} goes once, after the last step, unless it was written away`, async () => {
    const { w, a, task, row } = await held();
    tick();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], status: TODO });
    const out = sends();
    const person = w.t.withIdentity({ subject: `${a.user}|s` });
    let awayNow = false;
    let writtenAway = false;
    const step: Record<string, () => Promise<unknown>> = {
      away: async () => { awayNow = true; await w.patch(task._id, { workspace: `user:${a.user}` }); },
      back: async () => { awayNow = false; await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); },
      level: async () => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); },
      lift: async () => { tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); },
    };
    const order = [...start, ...end];
    for (let i = 0; i < 3; i++) {
      await step[order[i]]();
      if (when === i + 1) {
        writtenAway = awayNow;
        await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Mine" });
        await settle();
      }
    }
    expect(out.filter((u) => u.endsWith("/comment"))).toHaveLength(0);
    await step[order[3]]();
    tick();
    await deliver(w, a);
    await settle();
    expect(out.filter((u) => u.endsWith("/comment"))).toHaveLength(writtenAway ? 0 : 1);
    expect((await row()).external.comments_waiting).toBeUndefined();
  });
}

const pending = async (w: any, names: string[]) =>
  (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.state.kind === "pending" && names.some((n) => x.name.includes(n))).map((x: any) => x.name);

test("a comment written under a level is marked in the transaction that wrote it", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], status: TODO });
  await w.apply(a.source, secret());
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  await holding(async () => { await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Mine" }); });
  expect((await row()).external.comments_waiting).toHaveLength(1);
  expect(await pending(w, ["pushComment"])).toHaveLength(1);
});

test("a task that is back while the level is still on sends and schedules nothing", async () => {
  const { w, a, task, row } = await held();
  tick();
  jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], status: TODO });
  await w.apply(a.source, secret());
  const person = w.t.withIdentity({ subject: `${a.user}|s` });
  await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Mine" });
  await settle();
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await edit(w, a, task._id, "title", "Typed");
  await w.t.run(async (ctx: any) => { await ctx.db.patch(task._id, { workspace: `team:${a.team}`, external: { ...(await ctx.db.get(task._id)).external, held_fields: ["title"] } }); });
  expect((await row()).external.comments_waiting).toHaveLength(1);
  await holding(async () => { await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); });
  expect(await pending(w, ["pushTask", "pushComment"])).toEqual([]);
});
