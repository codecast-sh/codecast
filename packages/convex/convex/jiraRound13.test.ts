// The rules of round 13 (issue-sync.md S15), each held by a case of its own: a comment whose answer was lost, a push that goes out only while it holds the lease, what `unconfirmed` lists,
// what a refused write takes back, and a refused description that keeps its note.
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { textHash as textHashOf } from "./lib/issueProviders/jiraMapping";
import { LEVEL, SECRET, deliver, edit, everywhere, held, jira, open, push, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); setSystemTime(NOW); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const J = { summary: SECRET, description: adf("The details"), labels: ["hr"] };
const web = async (w: any, a: any, row: any, args: any) => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, ...args }); await settle(); };
const quiet = async (row: any) => { for (let i = 0; i < 80 && (await row()).external.push_lease !== undefined; i++) { await new Promise((r) => setTimeout(r, 25)); await settle(); } };
const answerWith = (status: number, when: (i: any, init: any) => boolean) => { const inner = globalThis.fetch; globalThis.fetch = (async (i: any, init: any) => when(i, init) ? new Response("{}", { status }) : inner(i, init)) as any; };
const isComment = (i: any, init: any) => init?.method === "POST" && String(i).endsWith("/comment");
const theirs = (text: string) => [{ id: "501", body: adf(text), author: { accountId: "bot", displayName: "Bot" }, created: jt(Date.now()), updated: jt(Date.now()) }];

// 3. A comment that reached Jira and whose answer was lost is the one Jira shows back, not a second comment, and it loses its mark.
test("a comment whose answer was lost comes back from Jira as the same comment, with no mark", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  answerWith(504, isComment);
  await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Hello" }); await settle();
  expect((await w.comments()).find((c: any) => c.text === "Hello")?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed", answer_lost: true });
  tick(5000); await w.apply(a.source, open(), theirs("Hello"));
  const all = (await w.comments()).filter((c: any) => c.text === "Hello");
  expect(all.length).toBe(1);
  expect(all[0].external).toMatchObject({ provider: "jira", ours: true });
  expect(all[0].external.id).toContain("501");
  expect(all[0].external.not_sent).toBeUndefined();
});

test("a comment Jira refused keeps its mark, and a different comment of Jira's does not take it", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  answerWith(400, isComment);
  await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Hello" }); await settle();
  tick(5000); await w.apply(a.source, open(), theirs("Something else"));
  const mine = (await w.comments()).find((c: any) => c.text === "Hello");
  expect(mine?.external).toEqual({ provider: "jira", ours: true, not_sent: true, not_sent_why: "failed" });
  expect((await w.comments()).length).toBe(2);
});

test("the mark of a Jira comment is not taken by a comment of another provider with the same words", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J);
  answerWith(400, isComment);
  await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webAddComment, { short_id: (await row()).short_id, text: "Hello" }); await settle();
  await w.t.run(async (ctx: any) => { const { upsertComment } = await import("./lib/issueComments"); await upsertComment(ctx, task._id, { provider: "github", id: "g1", body: "Hello", author: "gh" } as any); });
  expect((await w.comments()).filter((c: any) => c.text === "Hello").map((c: any) => c.external.provider).sort()).toEqual(["github", "jira"]);
});

// 4. A push whose lease went to another before its write goes no further, so an older push cannot overwrite a newer one.
test("a push that lost its lease before its write sends nothing, and its fields queue behind the holder", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  await edit(w, a, task._id, "title", "First");
  const inner = globalThis.fetch; let taken = false;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (!taken && (init?.method ?? "GET") === "GET" && String(i).includes("/issue/")) {
      taken = true; tick(6 * 60_000);
      await edit(w, a, task._id, "title", "Second");
      await holding(async () => { await w.t.mutation(internal.issuePush.begin, { task_id: task._id, fields: ["title"] }); });
    }
    return r;
  }) as any;
  const before = j.puts.length;
  await holding(async () => { await push(w, task._id, ["title"]); });
  expect(taken).toBe(true);
  expect(j.puts.length).toBe(before);
  expect(j.f.summary).toBe(SECRET);
  const ext = (await row()).external;
  expect(ext.sent?.title ?? []).not.toContain(textHashOf("First"));
  expect(ext.push_queued ?? []).toContain("title");
});

// 5. What `unconfirmed` lists: the edits made here that Jira has not accepted, no more and no fewer.
test("a field edited again while the first push of it runs stays unconfirmed after the first stamp", async () => {
  const { w, a, task, row } = await held(); tick(); jira(J); await deliver(w, a); await settle();
  const inner = globalThis.fetch; let again = false;
  globalThis.fetch = (async (i: any, init: any) => {
    const r = await inner(i, init);
    if (init?.method === "PUT" && !again) { again = true; tick(1000); await holding(async () => { await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, title: "Second" }); const jobs = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask")); await w.t.action(internal.issueSync.pushTask, jobs[jobs.length - 1].args[0]); }); }
    return r;
  }) as any;
  await holding(async () => {
    await w.t.withIdentity({ subject: `${a.user}|s` }).mutation(api.tasks.webUpdate, { short_id: (await row()).short_id, title: "First" });
    const jobs = (await w.scheduled()).filter((x: any) => x.name.includes("pushTask")); await w.t.action(internal.issueSync.pushTask, jobs[0].args[0]);
    const ext = (await row()).external;
    expect(again).toBe(true);
    expect(ext.unconfirmed).toContain("title");
  });
});

test("a field a read shows with our value leaves unconfirmed, labels too, and one in flight does not", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  const inner = globalThis.fetch;
  globalThis.fetch = (async (i: any, init: any) => { const r = await inner(i, init); return init?.method === "PUT" ? new Response("{}", { status: 502 }) : r; }) as any;
  await holding(async () => { await web(w, a, row, { title: "Mine", labels: ["hr", "mine"] }); await push(w, task._id, ["title", "labels"]); });
  globalThis.fetch = inner;
  expect(j.f.summary).toBe("Mine");
  expect((await row()).external.unconfirmed).toEqual(expect.arrayContaining(["title", "labels"]));
  tick(5000); await deliver(w, a); await settle();
  expect((await row()).external.unconfirmed ?? []).toEqual([]);
});

test("a field Jira is never sent is not listed as unconfirmed", async () => {
  const { w, a, row } = await held(); tick(); jira(J);
  await web(w, a, row, { priority: "high" }); await quiet(row);
  expect((await row()).external.unconfirmed ?? []).toEqual([]);
});

// 6. A write Jira refused for certain wrote nothing: what it noted as ours goes again, and nothing an earlier write noted.
const TEXT = "Acme breach";
const refusedThenSaidInJira = async (status: number) => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  j.fail = status; await web(w, a, row, { title: TEXT }); await quiet(row); j.fail = false;
  await web(w, a, row, { title: "Calm" });
  tick(); j.f.summary = TEXT; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  return { w, task, row };
};

test("words Jira refused for good are Jira's when it says them later: a level takes them", async () => {
  const { w, task, row } = await refusedThenSaidInJira(400);
  expect((await row()).title).not.toContain(TEXT);
  expect(await everywhere(w, task._id, ["sync_actions", "sync_outbox", "sync_heads", "change_log"])).not.toContain(TEXT);
});

test("words whose write may have landed (a 502) stay ours when Jira says them later", async () => {
  const { row } = await refusedThenSaidInJira(502);
  expect((await row()).title).toBe(TEXT);
});

test("a refusal takes back only what its own write added: a text an earlier write held stays ours", async () => {
  const { w, a, task, row } = await held(); tick(); const j = jira(J); await deliver(w, a); await settle();
  await web(w, a, row, { title: TEXT }); await quiet(row);
  await web(w, a, row, { title: "Calm" }); await quiet(row);
  j.fail = 400; await web(w, a, row, { title: TEXT }); await quiet(row); j.fail = false;
  await web(w, a, row, { title: "Calmer" }); await quiet(row);
  tick(); j.f.summary = TEXT; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  tick(); j.f.security = LEVEL; j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  expect((await row()).title).toBe(TEXT);
});

// 7. A refused description keeps its note past the next read, until the description is edited again or a push of it goes through.
const refusedDescription = async () => {
  const { w, a, task, row } = await held(); tick();
  const j = jira({ summary: SECRET, description: adf("Jira new desc"), labels: ["hr"] }); tick();
  await edit(w, a, task._id, "description", "Typed here"); await push(w, task._id, ["description"]);
  expect((await row()).external.last_error).toContain("its description changed in Jira");
  tick(15 * 60_000); await deliver(w, a); await settle();
  expect((await row()).description).toBe("Jira new desc");
  return { w, a, task, row, j };
};

test("the note of a description that was not sent stays after the read that brings Jira's in, and after a push of another field", async () => {
  const { w, a, task, row } = await refusedDescription();
  expect((await row()).external.last_error).toContain("its description changed in Jira");
  await edit(w, a, task._id, "title", "Another title"); await push(w, task._id, ["title"]); await settle();
  expect((await row()).external.last_error).toContain("its description changed in Jira");
});

test("the note goes when the description is edited and a push of it goes through", async () => {
  const { w, a, task, row, j } = await refusedDescription();
  await edit(w, a, task._id, "description", "Typed again"); await push(w, task._id, ["description"]); await settle();
  expect(j.puts.length).toBeGreaterThan(0);
  expect((await row()).external.last_error).toBeUndefined();
});

test("a description edited again and refused again says its new note once", async () => {
  const { w, a, task, row, j } = await refusedDescription();
  j.f.description = adf("Jira newer desc"); tick();
  await edit(w, a, task._id, "description", "Typed again"); await push(w, task._id, ["description"]); await settle();
  const note = (await row()).external.last_error as string;
  expect(note.match(/its description changed in Jira/g)?.length).toBe(1);
});

test("a push of another field that fails says its own error and keeps the note of the description", async () => {
  const { w, a, task, row, j } = await refusedDescription();
  j.fail = 400; await edit(w, a, task._id, "title", "Another title"); await push(w, task._id, ["title"]); await settle(); j.fail = false;
  const note = (await row()).external.last_error as string;
  expect(note).toContain("its description changed in Jira");
  expect(note.replace(/\S+: its description changed in Jira[\s\S]*?edit it in Jira ?/, "").trim().length).toBeGreaterThan(0);
});

test("the note of a description that was not sent goes with a read that brings a change made after the refusal", async () => {
  const { w, a, row, j } = await refusedDescription();
  expect((await row()).external.last_error).toContain("its description changed in Jira");
  tick(15 * 60_000); j.f.description = adf("Jira newer desc"); j.f.updated = jt(Date.now()); await deliver(w, a); await settle();
  expect((await row()).description).toBe("Jira newer desc");
  expect((await row()).external.last_error).toBeUndefined();
});
