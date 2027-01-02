// The rules of round 14 (issue-sync.md S15): a push stops when a level took the task out, a comment of ours is linked only to the comment it is, `unconfirmed` keeps an edit its first push has
// not reached, and the rules of round 13 that had no test that goes red without them.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { textHash } from "./lib/issueProviders/jiraMapping";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
const mine = (w: any, a: any) => w.t.withIdentity({ subject: `${a.user}|s` });
const web = async (w: any, a: any, row: any, args: any) => { await mine(w, a).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args }); await settle(); };
const comment = async (w: any, a: any, row: any, text: string) => { await mine(w, a).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text }); await settle(); };
const answerWith = (status: number) => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => init?.method === "POST" && String(i).endsWith("/comment") ? new Response("{}", { status }) : inner(i, init)) as any; return inner; };
const theirs = (text: string, id = "501", at = Date.now()) => [{ id, body: adf(text), author: { accountId: "bot", displayName: "Bot" }, created: jt(at), updated: jt(at) }];
const hello = async (w: any) => (await w.comments()).filter((c: any) => c.text === "Hello");
const kept = async (w: any) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync").map((h: any) => [h.field, h.old_value]);
const lift = async (w: any, a: any, j: any) => { tick(); delete j.f.security; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };
const lvl = async (w: any, a: any, j: any) => { tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle(); };

// 1. A level that arrives between the first read of a push and its write stops the push.
test("a level that comes between the read of a push and its write stops the write, and our words stay ours at a later level", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  await edit(w, a, task._id, "title", "Our own title");
  const inner = globalThis.fetch; let seen = false;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (!seen && (init?.method ?? "GET") === "GET" && String(i).includes("/issue/10001")) { seen = true; tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await w.applyBare(a.source, secret()); }
    return r;
  }) as any;
  await push(w, task._id, ["title"]); await settle();
  expect(seen).toBe(true);
  expect(j.puts).toEqual([]);
  expect((await row()).external.restricted).toBeDefined();
  expect((await row()).external.push_queued ?? []).toEqual([]);
  globalThis.fetch = inner;
  await lift(w, a, j); await lvl(w, a, j);
  expect(await everywhere(w, task._id, ["sync_actions", "sync_outbox", "sync_heads", "change_log"])).toContain("Our own title");
});

// 2. A comment of ours is linked to the comment it is.
test("a refused comment is not linked to the comment Jira delivers for the one posted after it", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  const inner = answerWith(400); await comment(w, a, row, "Hello"); globalThis.fetch = inner;
  expect((await hello(w))[0].external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed" });
  await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: (await ctx.db.query("tasks").first())._id, author: "Bea", text: "Hello", comment_type: "note", created_at: Date.now() }); });
  tick(1000); await w.apply(a.source, open(), theirs("Hello"));
  const rows = await hello(w);
  expect(rows.length).toBe(2);
  expect(rows.find((c: any) => c.author === "Bea").external.id).toContain("501");
  expect(rows.find((c: any) => c.author !== "Bea").external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed" });
});

test("a comment refused, or never sent under a level, does not take over somebody else's comment with the same words", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  const inner = answerWith(400); await comment(w, a, row, "Hello"); globalThis.fetch = inner;
  await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: (await ctx.db.query("tasks").first())._id, author: "Bea", text: "Hello", comment_type: "note", created_at: Date.now(), external: { provider: "jira", ours: true, not_sent: true } }); });
  tick(1000); await w.apply(a.source, open(), theirs("Hello"));
  const rows = await hello(w);
  expect(rows.length).toBe(3);
  expect(rows.filter((c: any) => c.external?.not_sent).length).toBe(2);
  expect(rows.filter((c: any) => c.external?.id).length).toBe(1);
});

test("a comment whose answer was lost is the one Jira delivers at the next reconcile, and not one made an hour before or after", async () => {
  for (const when of [20_000, 60 * 60_000, -60 * 60_000]) {
    const { w, a, row } = await held(); tick(); jira(J);
    const inner = answerWith(504); await comment(w, a, row, "Hello"); globalThis.fetch = inner;
    expect((await hello(w))[0].external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed", answer_lost: true });
    const made = Date.now();
    tick(15 * 60_000);
    await w.apply(a.source, open(), theirs("Hello", "501", made + when));
    const rows = await hello(w);
    expect(rows.length, String(when)).toBe(when === 20_000 ? 1 : 2);
    if (when === 20_000) expect(rows[0].external.not_sent).toBeUndefined();
    else expect(rows.filter((c: any) => c.external?.not_sent).length).toBe(1);
  }
});

test("a post that Jira refused with a 4xx, or never made, carries no answer_lost, and a lost connection does", async () => {
  for (const [how, lost] of [[400, false], [429, false], [500, true], [408, true]] as const) {
    const { w, a, row } = await held(); tick(); jira(J);
    const inner = answerWith(how); await comment(w, a, row, "Hello"); globalThis.fetch = inner;
    expect((await hello(w))[0].external.answer_lost, String(how)).toBe(lost ? true : undefined);
  }
  const { w, a, row } = await held(); tick(); jira(J); const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { if (init?.method === "POST" && String(i).endsWith("/comment")) throw new TypeError("fetch failed"); return inner(i, init); }) as any;
  await comment(w, a, row, "Hello");
  expect((await hello(w))[0].external.answer_lost).toBe(true);
});

// 3. `unconfirmed` keeps an edit whose own push has not begun, and a late read does not clear one.
test("an edit made while a push runs, whose own push has not begun, stays unconfirmed after the first stamp, and the lift keeps it in the history", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  const inner = globalThis.fetch; let again = false;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (init?.method === "PUT" && !again) { again = true; tick(1000); await web(w, a, row, { title: "Second" }); }
    return r;
  }) as any;
  await holding(async () => { await web(w, a, row, { title: "First" }); const jobs = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask")); await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]); });
  expect(again).toBe(true);
  expect((await row()).external.unconfirmed).toContain("title");
  globalThis.fetch = inner;
  await holding(async () => { await lvl(w, a, j); await lift(w, a, j); });
  expect(await kept(w)).toContainEqual(["title", "Second"]);
});

// A read fetched before our write of the field, or before the push that wrote it ended, says nothing of it: each of the two marks alone is enough.
for (const mark of ["field_ts", "pushed_over", "both"] as const) test(`a read older than our write of a field does not clear it from unconfirmed (${mark})`, async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  tick(10_000); const old = Date.now();
  tick(10_000); await web(w, a, row, { title: "First" }); await push(w, task._id, ["title"]); await settle();
  await holding(async () => { tick(); await web(w, a, row, { title: SECRET }); });
  if (mark !== "both") { const ext = (await w.task(task._id)).external; await w.patch(task._id, { external: { ...ext, ...(mark === "field_ts" ? { pushed_over: undefined } : { field_ts: undefined }) } }); }
  expect((await row()).external.unconfirmed).toContain("title");
  await w.apply(a.source, open({ summary: SECRET, labels: ["hr", "extra"], updated: jt(old) }));
  expect((await row()).external.unconfirmed).toContain("title");
  await holding(async () => { await lvl(w, a, j); });
  expect((await row()).external.dropped?.fields).toContain("title");
});

// 8. Rules of round 13 that no test caught.
test("a field in flight is not cleared from unconfirmed by a read that shows our value", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  const inner = globalThis.fetch; let during: any;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (init?.method === "PUT" && during === undefined) { tick(1000); await deliver(w, a); during = (await row()).external.unconfirmed; }
    return r;
  }) as any;
  await web(w, a, row, { title: "Mine" }); await push(w, task._id, ["title"]); await settle();
  expect(j.f.summary).toBe("Mine");
  expect(during).toContain("title");
  expect((await row()).external.unconfirmed).toBeUndefined();
});

test("a refused write takes back its own digests and not those of an earlier, different text", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => { const r = await inner(i, init); return init?.method === "PUT" ? new Response("{}", { status: 502 }) : r; }) as any;
  await web(w, a, row, { title: "Calm" }); await push(w, task._id, ["title"]); await settle();
  globalThis.fetch = inner;
  j.fail = 400; await web(w, a, row, { title: "Acme breach" }); await push(w, task._id, ["title"]); await settle(); j.fail = false;
  const ext = (await w.task(task._id)).external;
  expect(ext.sent.title).toContain(textHash("Calm"));
  expect(ext.sent.title).not.toContain(textHash("Acme breach"));
  expect(j.f.summary).toBe("Calm");
  expect(ext.wrote_ever.title).toContain(textHash("Calm"));
  expect(ext.wrote_ever.title).not.toContain(textHash("Acme breach"));
});

test("the groups of a push refused apart go out only while the push holds its lease", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J);
  await w.patch(task._id, { workspace: `user:${a.user}` });
  await web(w, a, row, { title: "Away title", description: "Away description" });
  const inner = globalThis.fetch; let puts = 0, taken = false;
  globalThis.fetch = (async (i: any, init: any) => {
    if (init?.method === "PUT") { puts++; return new Response(JSON.stringify({ errorMessages: ["no"] }), { status: 400 }); }
    if (puts === 1 && !taken && (init?.method ?? "GET") === "GET" && String(i).includes("/issue/10001")) {
      taken = true; tick(6 * 60_000);
      await holding(async () => { const slot: any = await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }); await w.t.mutation(internal.issuePush.end, { task_id: task._id, lease: slot.lease }); });
    }
    return inner(i, init);
  }) as any;
  await holding(async () => { await w.patch(task._id, { workspace: `team:${a.team}` }); await w.t.mutation(internal.issuePush.resume, { task_ids: [task._id] }); });
  const jobs = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask"));
  await holding(async () => { await w.t.action(internal.issueSync.pushTask, jobs[jobs.length - 1].args[0]); });
  expect(taken).toBe(true);
  expect(puts).toBe(1);
  expect(j.puts).toEqual([]);
});
