// What waits across a restriction, and how a task is found and kept when its issue is read late or twice (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue } from "./lib/issueProviders/jira.testkit";
import { restrictedTitle } from "./lib/issueRestricted";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, expectNowhere, held, jira, open, secret, tick } from "./jiraLift.testkit";
import { patchTask } from "./lib/taskWrite";

const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

describe("the text a person wrote stays when a read of Jira replaces it", () => {
  test("a description and a title typed here, replaced by Jira's, are kept in a row the restriction leaves, and nothing of Jira's is", async () => {
    const { w, a, task } = await held();
    await w.patch(task._id, { description: "Three pages of my own notes", title: "My own title" });
    tick();
    await w.apply(a.source, open({ summary: "Jira's new title", description: adf("Jira moved on") }));
    tick();
    await w.apply(a.source, open({ summary: "Jira's newer title", description: adf("Jira moved on again") }));
    tick();
    await w.apply(a.source, secret({ summary: "Jira's newer title", description: adf("Jira moved on again") }));
    const kept = (await w.history()).filter((h) => h.action === "text_replaced_by_sync");
    // One row per text a person wrote: the second read replaced Jira's own text, which is no one's to keep.
    expect(kept.map((h) => [h.field, h.old_value]).sort()).toEqual([["description", "Three pages of my own notes"], ["title", "My own title"]]);
    await expectNowhere(w, task._id, ["Jira moved on", "Jira's new", "The details", SECRET]);
  });
});

describe("what was waiting to be pushed when the level landed is dropped, and the lift sends nothing", () => {
  const kept = async (w: any) => (await w.history()).filter((h: any) => h.action === "text_replaced_by_sync").map((h: any) => [h.field, h.old_value]);

  test("a description typed here that waited behind a push goes with the level: nothing waits, nothing is sent at the lift, and the typed text is in the history", async () => {
    const { w, a, task, row } = await held();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    await w.patch(task._id, { description: "Typed here, not sent", external: { ...(await row()).external, push_lease: Date.now(), push_fields: ["title"], push_queued: ["description"] } });
    tick();
    await w.apply(a.source, secret());
    const hidden = (await row()).external;
    expect([hidden.push_lease, hidden.push_fields, hidden.push_queued, hidden.held_fields]).toEqual([undefined, undefined, undefined, undefined]);
    expect((await row()).description).toBe("Typed here, not sent");
    tick();
    await w.apply(a.source, open());
    await settle();
    expect(j.puts).toEqual([]);
    expect((await row()).description).toBe("The details");
    expect(await kept(w)).toEqual([["description", "Typed here, not sent"]]);
  });

  test("an edit made while the task is restricted is never sent: nothing is scheduled, nothing is held, and the lift brings Jira's text", async () => {
    const { w, a, task, row } = await held();
    await w.patch(task._id, { description: "Typed before the level" });
    tick();
    await w.apply(a.source, secret());
    const fake = fakeJira(alive(() => undefined));
    globalThis.fetch = fake.fetch;
    await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { description: "Edited while restricted" }); });
    expect((await w.scheduled()).filter((j: any) => /pushTask|pushComment/.test(j.name))).toEqual([]);
    expect(await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["description"] })).toEqual({ skipped: "no_external" });
    expect(fake.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect((await row()).external.held_fields).toBeUndefined();
    expect((await row()).external.push_lease).toBeUndefined();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    tick();
    await w.apply(a.source, open());
    await settle();
    expect(j.puts).toEqual([]);
    expect((await row()).description).toBe("The details");
    expect(await kept(w)).toEqual([["description", "Edited while restricted"]]);
  });

  test("a title typed over the placeholder is replaced by Jira's at the lift and kept in the history, and nothing goes out", async () => {
    const { w, a, task, row } = await held();
    tick();
    await w.apply(a.source, secret());
    await w.t.run(async (ctx: any) => { await patchTask(ctx, await ctx.db.get(task._id), { title: "Typed over the placeholder" }); });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["title"] });
    expect((await row()).external.held_fields).toBeUndefined();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    tick();
    await w.apply(a.source, open());
    await settle();
    expect((await row()).title).toBe(SECRET);
    expect(j.puts).toEqual([]);
    expect(await kept(w)).toEqual([["title", "Typed over the placeholder"]]);
  });

  test("a field the lifting read takes Jira's value for, and nobody edited meanwhile, is not pushed back", async () => {
    const { w, a, task, row } = await held();
    tick();
    await w.apply(a.source, secret());
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    tick();
    await w.apply(a.source, open());
    await settle();
    expect((await row()).title).toBe(SECRET);
    expect(j.puts).toEqual([]);
    expect((await row()).external.held_fields).toBeUndefined();
  });
});

describe("a label added in Jira just before a push of ours arrives, and a status set soon after a create is not lost", () => {
  test("Jira's own clock: the write that carries our label also carries theirs, and the next read brings it in", async () => {
    const { w, a, task, row } = await held({ labels: ["bug"] });
    tick();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["bug", "customer-acme"] });
    const inner = globalThis.fetch;
    // Jira stamps its `updated` when the write arrives, and the answer takes a moment to come back.
    globalThis.fetch = (async (input: any, init: any) => {
      const res = await inner(input, init);
      if (init?.method === "PUT") setSystemTime(Date.now() + 200);
      return res;
    }) as typeof fetch;
    await w.patch(task._id, { labels: ["bug", "p1"] });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["labels"] });
    tick();
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001" });
    expect([...(await row()).labels].sort()).toEqual(["bug", "customer-acme", "p1"]);
    expect([...j.f.labels].sort()).toEqual(["bug", "customer-acme", "p1"]);
  });

  test("a status set after a create as open, refused by a rate limit, is still ours when the create's own read comes", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const id = await w.local(a, { title: "Mine" });
    const created = fakeJira(alive((c) => c.path === "/rest/api/3/project/10000" ? { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", hierarchyLevel: 0 }] } } : c.method === "POST" && c.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10001", key: "ENG-7" } } : undefined));
    globalThis.fetch = created.fetch;
    await w.t.action(internal.issueSync.pushNewTask, { task_id: id });
    tick(5000);
    const j = jira({ summary: "Mine", description: null, labels: [] }, { fail: true });
    await w.patch(id, { status: "in_progress" });
    await holding(async () => { await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["status"] }); });
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_created", issue_id: "10001", deferred: true });
    expect((await w.task(id)).status).toBe("in_progress");
    j.fail = false;
    await w.t.action(internal.issueSync.pushTask, { task_id: id, fields: ["status"], attempt: 1, since: Date.now() });
    expect(j.f.status?.name).toBe("In Progress");
  });
});

describe("a task is found by the source that linked it when its workspace changed", () => {
  const priv = async (w: any, a: any, task: any) => await w.t.run(async (ctx: any) => {
    const c = await ctx.db.insert("conversations", { user_id: a.user, team_id: a.team, session_id: "s1", agent_type: "claude_code", status: "active", started_at: NOW, updated_at: NOW, message_count: 0, is_private: false, team_visibility: "full" });
    await ctx.db.patch(task._id, { conversation_ids: [c], first_linked_conversation: c });
    await patchConversationVisibility(ctx, await ctx.db.get(c), { is_private: true, team_visibility: "private" } as any);
  });

  test("a task made private through its session is read again, not imported twice, and is taken out when the issue is restricted", async () => {
    const { w, a, task, row } = await held();
    await priv(w, a, task);
    expect((await row()).workspace).toStartWith("user:");
    tick();
    await w.apply(a.source, open({ summary: SECRET + " v2" }));
    expect((await w.tasks()).map((t) => t.title)).toEqual([SECRET + " v2"]);
    tick();
    await w.apply(a.source, secret());
    expect((await w.tasks()).map((t) => t.title)).toEqual([restrictedTitle("ENG-7")]);
  });

  test("a task of another source is never taken: the other team's issue is its own", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const b = await w.mk("beta");
    await w.apply(b.source, open());
    const [theirs] = await w.tasks();
    await priv(w, b, theirs);
    expect(await w.t.query(refs().heldJiraIssue, { source_id: a.source, issue_id: "acme.atlassian.net:10001" })).toBeNull();
    await w.apply(a.source, open({ summary: "Alpha's copy" }));
    expect((await w.tasks()).map((t) => t.title).sort()).toEqual(["Alpha's copy", SECRET]);
    expect((await w.task(theirs._id)).title).toBe(SECRET);
  });

  test("the webhook's lookup is the same: a delivery for a task made private still finds it", async () => {
    const { w, a, task } = await held();
    await priv(w, a, task);
    const found = await w.t.query(refs().heldJiraIssue, { source_id: a.source, issue_id: "acme.atlassian.net:10001" });
    expect(found?.task_id).toBe(String(task._id));
  });
});

describe("an issue that moved out of the project and got a level, and one read late", () => {
  test("a task already marked gone is taken out when the next read finds the level, and it is not asked about again", async () => {
    const { w, a, row } = await held();
    const other = { project: { id: "10099", key: "HR" } };
    tick();
    jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], ...other });
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001" });
    expect((await row()).external.gone).toBe(true);
    expect((await row()).title).toBe(SECRET);
    tick();
    jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], ...other, security: LEVEL });
    await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_updated", issue_id: "10001" });
    expect([(await row()).title, (await row()).external.restricted]).toEqual([restrictedTitle("ENG-7"), true]);
    expect((await row()).description ?? "").toBe("");
    // Without a delivery nothing asks about a gone task again: a pull does not look at it.
    expect(await w.t.mutation(refs().nextHeldJira, { source_id: a.source })).toEqual([]);
  });

  test("a restricted read that was fetched before the level was lifted does nothing", async () => {
    const { w, a, row } = await held();
    tick();
    await w.apply(a.source, secret());
    const between = Date.now() + 1000;
    tick();
    await w.apply(a.source, open({ summary: "Open now" }));
    await w.apply(a.source, secret({ updated: jt(between) }));
    expect((await row()).title).toBe("Open now");
    expect((await row()).external.restricted).toBeUndefined();
    tick();
    await w.apply(a.source, secret({ summary: "Open now" }));
    expect((await row()).title).toBe(restrictedTitle("ENG-7"));
  });

  test("a read fetched before the level imports an issue that was not held, and the next read of it takes it out", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const old = open();
    tick();
    expect(await w.apply(a.source, secret())).toEqual({ skipped: "restricted" });
    await w.apply(a.source, old);
    expect((await w.tasks()).map((t) => t.title)).toEqual([SECRET]);
    // A pull finds the issue again (its window holds an issue changed since the pull before) and it is restricted.
    globalThis.fetch = fakeJira(alive((c) => (c.path.endsWith("/search/jql") ? { body: { issues: [secret()], isLast: true } } : undefined))).fetch;
    tick();
    await w.t.action(internal.issueSync.reconcileSources, {});
    const [task] = await w.tasks();
    expect([task.title, task.external.restricted]).toEqual([restrictedTitle("ENG-7"), true]);
  });
});
