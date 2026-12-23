// Every order of a task filed in another workspace ("away"), a security level ("level"), the task back ("back") and the level gone ("lift"),
// with a person's edit, comment or failing push made at each point between them (issue-sync.md S5, S14). Whichever order, five things hold:
//   1. nothing reaches Jira while the level is on, and nothing that waited reaches it after,
//   2. what the lift's read does not carry (anything written before it) is not sent by anyone else either: the only write is one made after the lift,
//   3. once the lift has been read the task equals Jira,
//   4. the text of a person's that Jira's replaces is in the history,
//   5. no text of Jira's is readable on the task while the level is on.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { adf } from "./lib/issueProviders/jira.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { SECRET, deliver, edit, expectNowhere, held, jira, push, tick } from "./jiraLift.testkit";
import { patchTask } from "./lib/taskWrite";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const TODO = { id: "1", name: "To Do", statusCategory: { key: "new" } };
const LEVEL = { id: "1", name: "Staff only" };
const DETAILS = "The details";
/** The sync log rows of the workspace a raw `w.patch` moved the task out of stay, as no real move leaves them. */
const SYNC_LOG = ["sync_actions", "sync_outbox", "sync_heads", "change_log"];

const FIELDS = {
  title: { value: "Typed", jira: (f: any) => f.summary, done: "Typed", replaced: true },
  status: { value: "in_progress", jira: (f: any) => f.status?.name, done: "In Progress", replaced: false },
  labels: { value: ["mine"], jira: (f: any) => (f.labels ?? []).join(), done: "mine", replaced: true },
  description: { value: "Words", jira: (f: any) => JSON.stringify(f.description), done: "Words", replaced: true },
  "a label taken off": { value: ["hr"], field: "labels", jira: (f: any) => (f.labels ?? []).join(), done: "hr", start: { labels: ["hr", "pay"] }, exact: true, replaced: false },
} as const;

const STARTS = [["away", "level"], ["level", "away"]] as const;
const ENDS = [["back", "lift"], ["lift", "back"]] as const;

/** What goes out to Jira that is not a read. A comment is answered. */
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
const comments = (out: string[]) => out.filter((u) => u.endsWith("/comment"));

/** Wait for a job the scheduler runs on a real timer: it is due, and may run a moment after `settle` returned. */
const until = async (done: () => boolean) => { for (let i = 0; i < 60 && !done(); i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };

/** The jobs a held run left pending, run by hand (a retry, a hold). */
const runPending = async (w: any) => {
  const jobs = (await w.t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect())).filter((x: any) => x.state.kind === "pending" && x.name.includes("issueSync"));
  for (const job of jobs) await w.t.action((internal as any)[job.name.split(":")[0]][job.name.split(":")[1]], job.args[0]).catch(() => {});
};

/** The steps of an order, as a test world carries them out. */
function steps(w: any, a: any, task: any, j: ReturnType<typeof jira>) {
  const step: Record<string, () => Promise<unknown>> = {
    away: () => w.patch(task._id, { workspace: `user:${a.user}` }),
    back: async () => { await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); await settle(); },
    level: async () => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); },
    lift: async () => { tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); },
  };
  return step;
}

for (const via of ["a task edit", "a push"] as const) for (const start of STARTS) for (const end of ENDS) for (const name of Object.keys(FIELDS) as (keyof typeof FIELDS)[]) for (const when of [1, 2, 3] as const) {
  test(`${name} edited by ${via} after step ${when} of ${[...start, ...end].join(", ")}`, async () => {
    const spec: any = FIELDS[name];
    const field: string = spec.field ?? name;
    const { w, a, task, row } = await held(spec.start ?? {});
    const first: any = await row();
    tick();
    const j = jira({ summary: SECRET, description: adf(DETAILS), labels: spec.start?.labels ?? ["hr"], status: TODO });
    const before = spec.jira(j.f);
    const out = sends();
    const step = steps(w, a, task, j);
    const order = [...start, ...end];
    // A write made after the lift, while the task is away, is an ordinary one: it waits for the task and goes out then, as before.
    const late = when === 3 && order[2] === "lift";
    const make = async () => {
      if (via === "a push") { await edit(w, a, task._id, field, spec.value); await push(w, task._id, [field]); return; }
      await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { [field]: spec.value }); });
      await settle();
    };
    for (let i = 0; i < 3; i++) {
      await step[order[i]]();
      if (when === i + 1) await make();
      // 5. the level is on after two steps whichever they are
      if (i === 1) await expectNowhere(w, task._id, [SECRET, DETAILS], SYNC_LOG);
    }
    // 1. nothing went while the level was on, and a write after the lift waits for the task to be back
    expect({ jira: spec.jira(j.f), puts: j.puts.length, comments: comments(out).length }).toEqual({ jira: before, puts: 0, comments: 0 });
    await step[order[3]]();
    tick();
    await deliver(w, a);
    await settle();
    const here: any = await row();
    expect(here.external.held_fields).toBeUndefined();
    if (late) {
      // 2. the write made after the lift goes once and is the only one
      expect(String(spec.jira(j.f))).toContain(spec.done);
      expect(j.puts.length).toBe(name === "status" ? 0 : 1);
      expect(field === "labels" ? here.labels.join() : here[field]).toBe(field === "labels" ? spec.value.join() : spec.value);
    } else {
      // 2 and 3. nothing written before the lift is sent, and the task is what Jira holds
      expect(j.puts.length).toBe(0);
      expect(spec.jira(j.f)).toBe(before);
      if (field === "labels") expect(here.labels.slice().sort().join()).toBe((spec.start?.labels ?? ["hr"]).slice().sort().join());
      else if (field === "status") expect(here.status).toBe(first.status);
      else expect(here[field]).toBe(field === "title" ? SECRET : "The details");
      // 4. the text of a person's that was replaced is kept
      const kept = (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync" && h.field === field).map((h: any) => h.old_value);
      // A label change that did not go says so in a row of its own, after the label.
      if (spec.replaced) expect(field === "labels" ? kept.filter((x: string) => x !== "a label change made here was not sent") : kept).toEqual([field === "labels" ? "mine" : spec.value]);
    }
    // the task syncs as before after the whole order
    await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { title: "After" }); });
    await until(() => j.f.summary === "After");
    expect(j.f.summary).toBe("After");
  });
}

for (const start of STARTS) for (const end of ENDS) for (const when of [1, 2, 3] as const) {
  test(`a comment written after step ${when} of ${[...start, ...end].join(", ")} is never sent`, async () => {
    const { w, a, task, row } = await held();
    tick();
    const j = jira({ summary: SECRET, description: adf(DETAILS), labels: ["hr"], status: TODO });
    const out = sends();
    const person = w.t.withIdentity({ subject: `${a.user}|s` });
    const step = steps(w, a, task, j);
    const order = [...start, ...end];
    for (let i = 0; i < 3; i++) {
      await step[order[i]]();
      if (when === i + 1) { await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Mine" }); await settle(); }
    }
    expect(comments(out)).toHaveLength(0);
    await step[order[3]]();
    tick();
    await deliver(w, a);
    await settle();
    await runPending(w);
    expect(comments(out)).toHaveLength(0);
    // a comment written once everything is over goes, so the task is not stuck
    await person.mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Later" });
    await until(() => comments(out).length > 0);
    expect(comments(out)).toHaveLength(1);
  });
}

for (const status of [429, 502, 400]) for (const start of STARTS) for (const end of ENDS) {
  test(`a push that failed with ${status} before ${[...start, ...end].join(", ")} sends nothing when the order is over`, async () => {
    const { w, a, task, row } = await held();
    tick();
    const j = jira({ summary: SECRET, description: adf(DETAILS), labels: ["hr"], status: TODO });
    const step = steps(w, a, task, j);
    j.fail = status;
    await edit(w, a, task._id, "title", "Typed");
    await holding(async () => { await push(w, task._id, ["title"]); });
    j.fail = false;
    const order = [...start, ...end];
    for (let i = 0; i < 3; i++) {
      await step[order[i]]();
      if (i === 1) { await runPending(w); await expectNowhere(w, task._id, [SECRET, DETAILS], SYNC_LOG); }
    }
    await step[order[3]]();
    tick();
    await deliver(w, a);
    await settle();
    await runPending(w);
    await settle();
    expect(j.puts).toEqual([]);
    const here: any = await row();
    expect({ title: here.title, held: here.external.held_fields, queued: here.external.push_queued, sent: here.external.sent }).toEqual({ title: SECRET, held: undefined, queued: undefined, sent: undefined });
    expect((await w.history()).filter((h: any) => h.action === "text_replaced_by_sync").map((h: any) => h.old_value)).toEqual(["Typed"]);
  });
}

for (const start of STARTS) for (const end of ENDS) {
  test(`a push in flight when ${start.join(" and ")} come may finish its request and records and sends nothing more (then ${end.join(", ")})`, async () => {
    const { w, a, task, row } = await held();
    tick();
    const j = jira({ summary: SECRET, description: adf(DETAILS), labels: ["hr"], status: TODO });
    const step = steps(w, a, task, j);
    const inner = globalThis.fetch;
    let once = true;
    globalThis.fetch = (async (i: any, init: any) => {
      const r = await inner(i, init);
      if (init?.method === "PUT" && once) { once = false; for (const s of start) await step[s](); }
      return r;
    }) as any;
    await edit(w, a, task._id, "title", "Typed");
    await push(w, task._id, ["title"]);
    expect(j.puts).toHaveLength(1);
    await expectNowhere(w, task._id, [DETAILS], SYNC_LOG);
    const mid: any = (await row()).external;
    // `sent` stays through a level, only to tell our own text coming back from Jira's: it never sends.
    expect({ sent: Object.keys(mid.sent ?? {}), queued: mid.push_queued, held: mid.held_fields, seen: mid.seen }).toEqual({ sent: ["title"], queued: undefined, held: undefined, seen: undefined });
    await step[end[0]]();
    await step[end[1]]();
    tick();
    await deliver(w, a);
    await settle();
    await runPending(w);
    expect(j.puts).toHaveLength(1);
    // the request landed, so Jira holds the title and the task is what Jira holds
    expect({ here: (await row()).title, jira: j.f.summary }).toEqual({ here: "Typed", jira: "Typed" });
  });
}
