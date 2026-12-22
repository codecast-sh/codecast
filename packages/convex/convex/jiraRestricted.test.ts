// An issue under a Jira security level hides from some of the people who can see the project, and the team is those people and
// more. Such an issue is not imported (its comments neither), and a task already held that becomes restricted stops syncing and
// has its synced content taken out of every copy codecast keeps (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { restrictedTitle } from "./lib/issueRestricted";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";

const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  log.mockRestore();
  setSystemTime();
  globalThis.fetch = realFetch;
  delete process.env.CONNECTION_SECRETS_KEY;
});

const SECRET = "Quarterly layoffs plan";
const LEVEL = { id: "10200", name: "Staff only" };
const jcomment = (id: string, text: string) => ({ id, body: adf(text), created: jt(NOW), author: { accountId: "acc-x", displayName: "Xi" } });
const secret = (over: Record<string, any> = {}) => issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL, updated: jt(Date.now()), ...over });

describe("an issue under a security level that is not held", () => {
  test("is not imported, and its comments are not", async () => {
    const w = await world();
    const a = await w.mk("alpha", undefined, "10000", false);
    const raw = secret({ comment: { comments: [jcomment("9001", "A comment too")], total: 1, startAt: 0, maxResults: 100 } });
    expect(await w.apply(a.source, raw, [jcomment("9001", "A comment too")])).toEqual({ skipped: "restricted" });
    expect(await w.tasks()).toEqual([]);
    expect(await w.comments()).toEqual([]);
  });

  test("is not imported by a pull either, and the others of the page are", async () => {
    const w = await world();
    await w.mk("alpha", undefined, "10000", false);
    const open = issue({ id: "10002", key: "ENG-8" }, { summary: "Plain issue", updated: jt(Date.now()) });
    globalThis.fetch = fakeJira(alive((c) => (c.path.endsWith("/search/jql") ? { body: { issues: [secret(), open], isLast: true } } : undefined))).fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect((await w.tasks()).map((t) => t.title)).toEqual(["Plain issue"]);
  });

  test("is not imported by a delivery, a comment event included", async () => {
    const w = await world();
    const a = await w.mk("alpha", undefined, "10000", false);
    globalThis.fetch = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: secret() } : undefined))).fetch;
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_created", issue_id: "10001", deferred: true });
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "comment_created", issue_id: "10001", comment_id: "9001", deferred: true });
    expect(await w.tasks()).toEqual([]);
  });

  test("every read asks Jira for the level", async () => {
    const w = await world();
    await w.mk("alpha", undefined, "10000", false);
    const fake = fakeJira(alive((c) => (c.path.endsWith("/search/jql") ? { body: { issues: [], isLast: true } } : undefined)));
    globalThis.fetch = fake.fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    const asked = fake.calls.find((c) => c.path.endsWith("/search/jql"))!;
    expect(JSON.stringify(asked.body.fields)).toContain("security");
  });

  test("a site that sends no level reads as before: an issue with none, or a null one, is imported", async () => {
    const w = await world();
    const a = await w.mk("alpha", undefined, "10000", false);
    await w.apply(a.source, issue({}, { summary: "Plain", updated: jt(Date.now()) }));
    await w.apply(a.source, issue({ id: "10002", key: "ENG-8" }, { summary: "Null level", security: null, updated: jt(Date.now()) }));
    expect((await w.tasks()).map((t) => t.title).sort()).toEqual(["Null level", "Plain"]);
  });
});

/** A held task with content in every copy codecast keeps, then the level is set in Jira. */
async function held() {
  const w = await world();
  const a = await w.mk("alpha");
  await w.apply(a.source, issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }), [jcomment("9001", "Jira side comment")]);
  const [task] = await w.tasks();
  await w.t.run(async (ctx: any) => {
    // The person's own comment, one posted from here (it carries Jira's id and `ours`), and one Jira brought in.
    await ctx.db.insert("task_comments", { task_id: task._id, author: "ana", text: "My own note", comment_type: "note", created_at: NOW });
    await ctx.db.insert("task_comments", { task_id: task._id, author: "ana", text: "Sent to Jira", comment_type: "note", created_at: NOW, external: { provider: "jira", id: "9100", ours: true } });
    await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "field_changed", field: "title", old_value: "Older secret title", new_value: SECRET, created_at: NOW });
    await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "field_changed", field: "status", old_value: "open", new_value: "in_progress", created_at: NOW });
    await ctx.db.insert("external_events", { team_id: a.team, source: "jira", kind: "issue_edited", title: SECRET, summary: "The details", task_id: task._id, issue: { provider: "jira", key: "ENG-7", title: SECRET }, dedupe_key: "k1", created_at: NOW });
    await ctx.db.insert("notifications", { recipient_user_id: a.user, type: "task_commented", entity_type: "task", entity_id: String(task._id), message: `New comment on ${SECRET}`, read: false, created_at: NOW });
    await ctx.db.insert("notifications", { recipient_user_id: a.user, type: "task_commented", entity_type: "task", entity_id: "someone-elses-task", message: "Not about this one", read: false, created_at: NOW });
  });
  const row = () => w.task(task._id);
  const restrict = (over: Record<string, any> = {}) => w.apply(a.source, secret(over));
  const copies = async () => JSON.stringify({
    task: await row(),
    comments: await w.comments(),
    history: await w.history(),
    events: await w.t.run(async (ctx: any) => await ctx.db.query("external_events").collect()),
    notes: await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect()),
  });
  return { w, a, task, row, restrict, copies };
}

describe("a held task whose issue becomes restricted", () => {
  test("holds nothing the issue said, in the task or in any copy", async () => {
    const { w, task, restrict, row, copies } = await held();
    expect(await copies()).toContain(SECRET);
    setSystemTime(Date.now() + 60_000);
    expect(await restrict({ updated: jt(Date.now()) })).toEqual({ skipped: "restricted" });
    const now = await row();
    expect(now.title).toBe(restrictedTitle("ENG-7"));
    expect(now.description ?? "").toBe("");
    expect(now.labels).toEqual([]);
    const everything = await copies();
    for (const word of [SECRET, "The details", "Older secret title", "Jira side comment", "Quarterly"]) expect(everything).not.toContain(word);
    expect(task._id).toBe(now._id);
  });

  test("keeps what the person made here: their comment, the one posted to Jira, the status and its history", async () => {
    const { w, restrict } = await held();
    await restrict();
    expect((await w.comments()).map((c) => c.text).sort()).toEqual(["My own note", "Sent to Jira"]);
    const kept = (await w.history()).filter((h) => h.field === "status");
    expect(kept).toHaveLength(1);
    const notes = (await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[];
    expect(notes.find((n) => n.entity_id === "someone-elses-task")?.message).toBe("Not about this one");
    expect(notes.find((n) => n.entity_id !== "someone-elses-task")?.message).toBe(restrictedTitle("ENG-7"));
    const events = (await w.t.run(async (ctx: any) => await ctx.db.query("external_events").collect())) as any[];
    expect(events[0].title).toBe(restrictedTitle("ENG-7"));
  });

  test("stops syncing: later reads change nothing, and nothing is pushed, the comments neither", async () => {
    const { w, a, task, row, restrict } = await held();
    await restrict();
    const before = JSON.stringify(await row());
    setSystemTime(Date.now() + 60_000);
    await restrict({ summary: "Even more secret", labels: ["more"], updated: jt(Date.now()) });
    await w.apply(a.source, secret({ summary: "Even more secret" }), [jcomment("9002", "Another")]);
    expect(JSON.stringify(await row())).toBe(before);
    expect((await w.comments()).map((c) => c.text).sort()).toEqual(["My own note", "Sent to Jira"]);
    const fake = fakeJira(alive(() => undefined));
    globalThis.fetch = fake.fetch;
    await w.patch(task._id, { title: "A title typed here" });
    expect(await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] })).toEqual({ skipped: "no_external" });
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  test("a delivery that finds the level set takes the content out as a pull does", async () => {
    const { w, a, row } = await held();
    globalThis.fetch = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: secret() } : undefined))).fetch;
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001", deferred: true });
    expect((await row()).title).toBe(restrictedTitle("ENG-7"));
    expect((await row()).external.restricted).toBe(true);
  });

  test("a push that was already running finds the level on its own read and sends nothing", async () => {
    const { w, task } = await held();
    const fake = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: secret() } : c.method === "PUT" ? { status: 204 } : undefined)));
    globalThis.fetch = fake.fetch;
    await w.patch(task._id, { title: "Typed here" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    expect(fake.calls.filter((c) => c.method === "PUT")).toEqual([]);
  });

  test("once the level is removed, Jira's content comes back, and Jira's comments with it", async () => {
    const { w, a, row, restrict } = await held();
    await restrict();
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Now open", description: adf("Open details"), labels: ["hr"], updated: jt(Date.now()) }), [jcomment("9001", "Jira side comment")]);
    const now = await row();
    expect(now.title).toBe("Now open");
    expect(now.description).toBe("Open details");
    expect(now.labels).toEqual(["hr"]);
    expect(now.external.restricted).toBeUndefined();
    expect((await w.comments()).map((c) => c.text).sort()).toEqual(["Jira side comment", "My own note", "Sent to Jira"]);
  });

  test("and a text Jira still holds as it was comes back too, though what we last recorded of it matched", async () => {
    const { w, a, row, restrict } = await held();
    await restrict();
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }));
    const now = await row();
    expect([now.title, now.description, now.labels]).toEqual([SECRET, "The details", ["hr"]]);
  });
});
