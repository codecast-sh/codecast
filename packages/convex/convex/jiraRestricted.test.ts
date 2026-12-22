// An issue under a Jira security level hides from some of the people who can see the project, and the team is those people and
// more. Such an issue is not imported (its comments neither), and a task already held that becomes restricted stops syncing and
// has its synced content taken out of every copy codecast keeps (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { restrictedTitle } from "./lib/issueRestricted";
import { isRestrictedIssue } from "./lib/issueProviders/jiraMapping";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";

const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
let log: ReturnType<typeof spyOn>;
beforeEach(() => {
  process.env.CONNECTION_SECRETS_KEY = KEY;
  delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS;
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(async () => {
  await settle();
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
    await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "updated", field: "title", old_value: "Older secret title", new_value: SECRET, created_at: NOW });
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
    // Only the time of the newest restricted read moves.
    const same = (r: any) => JSON.stringify({ ...r, external: { ...r.external, restricted_at: 0 } });
    expect(same(await row())).toBe(same(JSON.parse(before)));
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

describe("what a restriction takes out of a task: what a read of Jira wrote, and nothing a person wrote", () => {
  const TYPED = "Typed here and never sent";

  test("a task imported from Jira loses what the import wrote, and keeps what a person typed over it", async () => {
    const { w, task, restrict, row, copies } = await held();
    await w.patch(task._id, { description: TYPED, labels: ["mine"] });
    await restrict();
    const now = await row();
    expect([now.title, now.description, now.labels]).toEqual([restrictedTitle("ENG-7"), TYPED, ["mine"]]);
    expect(now.external.restricted).toBe(true);
    expect(await copies()).not.toContain(SECRET);
  });

  test("a task made here keeps its own title, description and labels, and only stops syncing", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const id = await w.local(a, { title: "My own task", description: "A page of my own words", labels: ["mine"] });
    await sendWithLevel(w, id);
    const now = await w.task(id);
    expect([now.title, now.description, now.labels, now.external.restricted]).toEqual(["My own task", "A page of my own words", ["mine"], true]);
  });

  test("a task made here loses a title that a read of Jira wrote later, and keeps the rest", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const id = await w.local(a, { title: "My own task", description: "A page of my own words", labels: ["mine"] });
    await sendWithLevel(w, id, false);
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: SECRET, description: adf("A page of my own words"), labels: ["mine"], updated: jt(Date.now()) }));
    expect((await w.task(id)).title).toBe(SECRET);
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: SECRET, description: adf("A page of my own words"), labels: ["mine"], security: LEVEL, updated: jt(Date.now()) }));
    const now = await w.task(id);
    expect([now.title, now.description, now.labels]).toEqual([restrictedTitle("ENG-7"), "A page of my own words", ["mine"]]);
    expect(JSON.stringify(await w.history())).not.toContain(SECRET);
  });

  test("the history of those fields follows the same rule: a read's rows go, a person's stay without the value they replaced", async () => {
    const { w, task, restrict, row } = await held();
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("task_history", { task_id: task._id, actor_type: "system", action: "updated", field: "title", old_value: "Older secret title", new_value: SECRET, created_at: NOW });
      await ctx.db.insert("task_history", { task_id: task._id, actor_type: "user", action: "updated", field: "title", old_value: SECRET, new_value: "My own title", created_at: NOW + 1 });
      await ctx.db.insert("task_history", { task_id: task._id, actor_type: "agent", action: "updated", field: "labels", old_value: "hr", new_value: "mine", created_at: NOW + 2 });
    });
    await w.patch(task._id, { title: "My own title" });
    await restrict();
    expect((await row()).title).toBe("My own title");
    const rows = (await w.history()).filter((h) => h.field === "title" || h.field === "labels");
    expect(rows.map((h) => [h.actor_type, h.field, h.old_value, h.new_value])).toEqual([["user", "title", "", "My own title"], ["agent", "labels", "", "mine"]]);
  });

  test("when the level is lifted a kept local text stays while Jira holds what we last saw, and gives way when Jira moved", async () => {
    const mk = async () => {
      const h = await held();
      await h.w.patch(h.task._id, { description: TYPED });
      await h.restrict();
      setSystemTime(Date.now() + 60_000);
      return h;
    };
    const same = await mk();
    await same.w.apply(same.a.source, issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }));
    expect((await same.row()).description).toBe(TYPED);
    const moved = await mk();
    await moved.w.apply(moved.a.source, issue({}, { summary: SECRET, description: adf("Jira changed it"), labels: ["hr"], updated: jt(Date.now()) }));
    expect((await moved.row()).description).toBe("Jira changed it");
  });

  test("an activity row of a commit or a pull request that names the task is left alone, one of Jira's is not", async () => {
    const { w, a, task, restrict } = await held();
    await w.t.run(async (ctx: any) => { await ctx.db.insert("external_events", { team_id: a.team, source: "github", kind: "commit", title: "fix: my own commit", summary: "body", sha: "abc", task_id: task._id, task_ids: [task._id], dedupe_key: "g1", created_at: NOW }); });
    await restrict();
    const rows = (await w.t.run(async (ctx: any) => await ctx.db.query("external_events").collect())) as any[];
    expect(rows.find((r) => r.source === "github")).toMatchObject({ title: "fix: my own commit", summary: "body" });
    expect(rows.find((r) => r.source === "jira")?.title).toBe(restrictedTitle("ENG-7"));
  });

  test("a notification of someone who is neither the owner nor the assignee loses a title that came from Jira, and keeps one written here", async () => {
    const { w, a, task, restrict, row } = await held();
    const member = await w.person(a, "Former", "former@example.com");
    const own = await w.local(a, { title: "My own task", short_id: "ct-2" });
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("notifications", { recipient_user_id: member, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message: `Ana assigned you to ct-1: ${SECRET}`, read: false, created_at: NOW });
      await ctx.db.insert("notifications", { recipient_user_id: member, type: "task_assigned", entity_type: "task", entity_id: String(own), message: "Ana assigned you to ct-2: My own task", read: false, created_at: NOW });
    });
    await restrict();
    const notes = (await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[];
    expect(notes.find((n) => n.recipient_user_id === member && n.entity_id === String(task._id))?.message).toBe(restrictedTitle("ENG-7"));
    expect(notes.find((n) => n.entity_id === String(own))?.message).toBe("Ana assigned you to ct-2: My own task");
    expect(JSON.stringify(notes)).not.toContain(SECRET);
    expect((await row()).title).toBe(restrictedTitle("ENG-7"));
  });

  test("a notification that quoted a title written here is left as it was", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const id = await w.local(a, { title: "My own task" });
    const member = await w.person(a, "Former", "former@example.com");
    await w.t.run(async (ctx: any) => { await ctx.db.insert("notifications", { recipient_user_id: member, type: "task_assigned", entity_type: "task", entity_id: String(id), message: "Ana assigned you to ct-1: My own task", read: false, created_at: NOW }); });
    await sendWithLevel(w, id);
    const notes = (await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[];
    expect(notes[0].message).toBe("Ana assigned you to ct-1: My own task");
  });
});

/**
 * A task made here is sent to Jira, which makes the issue; `level` says Jira's later reads show it under a level (a project whose
 * new issues all carry one), and a reconcile reads it.
 */
async function sendWithLevel(w: any, id: any, level = true) {
  const mine = await w.task(id);
  let made = false;
  globalThis.fetch = fakeJira(alive((c) => {
    if (c.method === "GET" && c.path === "/rest/api/3/project/10000") return { body: { id: "10000", key: "ENG", issueTypes: [{ id: "10002", name: "Task", subtask: false, hierarchyLevel: 0 }] } };
    if (c.method === "POST" && c.path === "/rest/api/3/issue") { made = true; return { status: 201, body: { id: "10001", key: "ENG-7" } }; }
    if (c.path.endsWith("/search/jql")) return { body: { issues: made && !String(c.body.jql).includes("project !=") ? [issue({}, { summary: mine.title, description: adf(mine.description ?? ""), labels: mine.labels ?? [], ...(level ? { security: LEVEL } : {}), updated: jt(Date.now() + 1000) })] : [], isLast: true } };
    return undefined;
  })).fetch;
  await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
  setSystemTime(Date.now() + 60_000);
  if (level) await w.t.action(internal.issueSync.reconcileSources, {});
}

describe("a read that began before the level was set", () => {
  test("is skipped, whether it carries the issue or its comments, and one at the same time is not newer", async () => {
    const { w, a, row, task } = await held();
    const at = Date.now() + 60_000;
    await w.apply(a.source, secret({ updated: jt(at) }));
    const old = issue({}, { summary: SECRET, description: adf("The details"), updated: jt(at - 1000) });
    expect(await w.apply(a.source, old, [jcomment("9001", "Jira side comment")])).toEqual({ skipped: "stale" });
    expect(await w.apply(a.source, issue({}, { summary: SECRET, description: adf("The details"), updated: jt(at) }), [jcomment("9001", "Jira side comment")])).toEqual({ skipped: "stale" });
    const now = await row();
    expect([now.title, now.external.restricted]).toEqual([restrictedTitle("ENG-7"), true]);
    expect((await w.comments()).map((c) => c.text)).not.toContain("Jira side comment");
    // A newer read without the level lifts it.
    await w.apply(a.source, issue({}, { summary: "Now open", updated: jt(at + 1000) }));
    expect((await row()).title).toBe("Now open");
    expect(task._id).toBeDefined();
  });
});

describe("an issue limited to project roles (a team-managed project's padlock)", () => {
  const limited = { issuerestrictions: { projectrole: [{ id: "10002", name: "Staff" }] }, shouldDisplay: true };
  const none = { issuerestrictions: {}, shouldDisplay: true };

  test("is told from one with none, and a site without the field behaves as before", () => {
    expect(isRestrictedIssue({ issuerestriction: limited })).toBe(true);
    expect(isRestrictedIssue({ issuerestriction: none })).toBe(false);
    expect(isRestrictedIssue({ issuerestriction: { issuerestrictions: { projectrole: [] } } })).toBe(false);
    expect(isRestrictedIssue({ issuerestriction: null })).toBe(false);
    expect(isRestrictedIssue({})).toBe(false);
    expect(isRestrictedIssue({ security: LEVEL })).toBe(true);
  });

  test("is not imported, and a held one is taken out", async () => {
    const w = await world();
    const a = await w.mk("alpha", undefined, "10000", false);
    expect(await w.apply(a.source, issue({}, { summary: SECRET, issuerestriction: limited, updated: jt(Date.now()) }))).toEqual({ skipped: "restricted" });
    expect(await w.tasks()).toEqual([]);
    await w.apply(a.source, issue({}, { summary: "Plain", issuerestriction: none, updated: jt(Date.now()) }));
    expect((await w.tasks()).map((t) => t.title)).toEqual(["Plain"]);
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Plain", issuerestriction: limited, updated: jt(Date.now()) }));
    expect((await w.tasks())[0].title).toBe(restrictedTitle("ENG-7"));
  });

  test("every read asks for the field next to the level", async () => {
    const w = await world();
    await w.mk("alpha", undefined, "10000", false);
    const fake = fakeJira(alive((c) => (c.path.endsWith("/search/jql") ? { body: { issues: [], isLast: true } } : undefined)));
    globalThis.fetch = fake.fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect(JSON.stringify(fake.calls.find((c) => c.path.endsWith("/search/jql"))!.body.fields)).toContain("issuerestriction");
  });
});

describe("an issue that moved to another project and got a level", () => {
  test("a delivery takes the content out before the task is marked gone", async () => {
    const { w, a, row } = await held();
    globalThis.fetch = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: secret({ project: { id: "10099", key: "HR" } }) } : undefined))).fetch;
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001", deferred: true });
    await w.sweep();
    const now = await row();
    expect([now.title, now.status, now.external.gone, now.external.restricted]).toEqual([restrictedTitle("ENG-7"), "dropped", true, true]);
    expect(JSON.stringify(await w.comments())).not.toContain("Jira side comment");
  });

  test("a reconcile that finds it outside the project does the same", async () => {
    const { w, row } = await held();
    globalThis.fetch = fakeJira(alive((c) => {
      if (!c.path.endsWith("/search/jql")) return undefined;
      return { body: { issues: String(c.body.jql).includes("project !=") ? [issue({}, { project: { id: "10099", key: "HR" }, security: LEVEL, updated: jt(Date.now() + 30_000) })] : [], isLast: true } };
    })).fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    const now = await row();
    expect([now.title, now.external.gone, now.external.restricted]).toEqual([restrictedTitle("ENG-7"), true, true]);
  });

  test("a reconcile dates the level by the update time Jira gives the issue, so a read before it cannot take it back", async () => {
    const { w, row } = await held();
    const at = Date.now() + 30_000;
    const asked: string[][] = [];
    globalThis.fetch = fakeJira(alive((c) => {
      if (!c.path.endsWith("/search/jql")) return undefined;
      if (!String(c.body.jql).includes("project !=")) return { body: { issues: [], isLast: true } };
      asked.push(c.body.fields);
      return { body: { issues: [issue({}, { project: { id: "10099", key: "HR" }, security: LEVEL, updated: jt(at) })], isLast: true } };
    })).fetch;
    await w.t.action(internal.issueSync.reconcileSources, {});
    expect(asked[0]).toContain("updated");
    expect((await row()).external.restricted_at).toBe(at);
  });

  test("a deletion of a restricted issue leaves it restricted", async () => {
    const { w, a, restrict, row } = await held();
    await restrict();
    await w.t.mutation(refs().markJiraGone, { source_id: a.source, issue_id: (await row()).external.id, project_id: (await row()).external.project_id });
    const now = await row();
    expect([now.status, now.external.restricted, now.title]).toEqual(["dropped", true, restrictedTitle("ENG-7")]);
  });
});

describe("a push or a comment that was on its way when the level landed", () => {
  test("a push in flight records nothing on the restricted task, and after the lift Jira's newer title is not written over by the push that was on its way", async () => {
    const { w, a, task, row } = await held();
    let summary = SECRET;
    const puts: unknown[] = [];
    const inner = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: issue({}, { summary, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }) } : c.method === "PUT" ? (puts.push(c.body), { status: 204 }) : undefined))).fetch;
    let once = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const out = await inner(input, init);
      if (once && init?.method === "PUT") { once = false; await w.apply(a.source, secret({ updated: jt(Date.now() + 5000) })); }
      return out;
    }) as typeof fetch;
    const was = (await row()).external.seen?.title;
    await w.patch(task._id, { title: "New title" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    const now = await row();
    // The title was the person's edit, so it stays. The push that was on its way records nothing on a task that is restricted.
    expect(now.title).toBe("New title");
    expect(now.external.restricted).toBe(true);
    expect(now.external.seen?.title).toBe(was);
    expect(now.external.field_ts?.title).toBeUndefined();
    puts.length = 0;
    setSystemTime(Date.now() + 60_000);
    summary = "Set in Jira";
    await w.apply(a.source, issue({}, { summary, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }));
    // The edit that waited is ours until it is sent (S5): the lifting read leaves it, and the push it brings finds Jira's newer title and writes nothing over it.
    expect((await row()).title).toBe("New title");
    await settle();
    expect(puts).toEqual([]);
    expect((await row()).external.held_fields).toBeUndefined();
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }));
    expect((await row()).title).toBe("Set in Jira");
  });

  test("the push's own read asks for the level and the padlock, and a restricted answer sends nothing", async () => {
    const { w, task } = await held();
    const fake = fakeJira(alive((c) => {
      if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") {
        const asked = String(c.query.get("fields") ?? "");
        return { body: issue({}, { summary: SECRET, ...(asked.includes("security") ? { security: LEVEL } : {}) }) };
      }
      return c.method === "PUT" ? { status: 204 } : undefined;
    }));
    globalThis.fetch = fake.fetch;
    const info = { external: { ...(await w.task(task._id)).external }, title: "x", description: "", status: "open", labels: [], assignee_cleared: false, assignee_emails: [] } as any;
    const { jiraAdapter } = await import("./lib/issueProviders/jira");
    const { CONN } = await import("./lib/issueProviders/jira.testkit");
    expect(await jiraAdapter.pushTask({}, CONN, info, new Set(["title"]))).toEqual({ skipped: "restricted", restricted_at: expect.any(Number) });
    expect(fake.calls.filter((c) => c.method === "PUT")).toEqual([]);
    const asked = String(fake.calls.find((c) => c.path === "/rest/api/3/issue/10001")!.query.get("fields"));
    expect(asked).toContain("issuerestriction");
  });

  test("a comment written here for a restricted task is not posted", async () => {
    const { w, a, task, restrict } = await held();
    await restrict();
    const fake = fakeJira(alive(() => undefined));
    globalThis.fetch = fake.fetch;
    const comment = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "ana", text: "For Jira", comment_type: "note", created_at: Date.now() }));
    expect(await w.t.action(internal.issueSync.pushComment, { comment_id: comment })).toEqual({ skipped: "no_external" });
    expect(fake.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(a).toBeDefined();
  });
});

describe("a comment of ours that Jira shows back", () => {
  test("is ours from then on, so a restriction does not take it away", async () => {
    const { w, a, task, restrict } = await held();
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: task._id, author: "ana", text: "mine twin", comment_type: "note", created_at: Date.now() }); });
    await w.apply(a.source, issue({}, { summary: SECRET, description: adf("The details"), labels: ["hr"], updated: jt(Date.now()) }), [jcomment("9050", "mine twin")]);
    await restrict();
    expect((await w.comments()).map((c) => c.text)).toContain("mine twin");
  });
});

void transition;
