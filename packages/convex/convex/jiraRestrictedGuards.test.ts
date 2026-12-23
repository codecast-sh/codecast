// The guards of the restriction code that each need a case of their own (issue-sync.md S14): what a restriction drops from `external`,
// whom it cleans a notification for, and the checks the Jira code makes before it writes.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { restrictedTitle } from "./lib/issueRestricted";
import { encryptConnectionSecret } from "./tokenConnectors";
import { serializeEndpoint } from "./lib/issueEndpoint";
import { CONN } from "./lib/issueProviders/jira.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { SECRET, held, jira, open, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
const refs = () => (internal as any).kaneoWebhooks;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const BOB = { accountId: "acc-bob", emailAddress: "bob@elsewhere.dev", displayName: "Bob Unmapped" };
const notes = async (w: any) => (await w.t.run(async (ctx: any) => await ctx.db.query("notifications").collect())) as any[];

describe("what a restriction drops from the task's external record, and what it keeps", () => {
  test("the assignee's name, the state's name and the last error go, and the clock of the thread moves", async () => {
    const { w, a, task, row } = await held({ assignee: BOB });
    await w.patch(task._id, { external: { ...(await row()).external, last_error: "ENG-7: Jira said no to Quarterly layoffs plan" } });
    const before = await row();
    expect([before.external.assignee_label, before.external.state_name]).toEqual(["Bob Unmapped", "To Do"]);
    tick();
    await w.apply(a.source, secret({ assignee: BOB }));
    const after = await row();
    expect([after.external.assignee_label, after.external.state_name, after.external.last_error]).toEqual([undefined, undefined, undefined]);
    expect(after.last_comment_at).toBeGreaterThan(before.last_comment_at ?? 0);
    expect(JSON.stringify(after)).not.toContain("Bob Unmapped");
  });

  test("the record of a field that goes goes with it, and the record of a field that stays stays", async () => {
    const { w, a, task, row } = await held();
    await w.patch(task._id, { description: "Typed here" });
    const before = (await row()).external;
    expect(Object.keys(before.from_jira).sort()).toEqual(["description", "descriptions_ever", "labels", "labels_ever", "title", "titles_ever"]);
    tick();
    await w.apply(a.source, secret());
    const after = (await row()).external;
    // The title and the labels were Jira's and went: nothing of them is recorded but the digests that find a copy of them. The description is the person's, and its record stays.
    expect(Object.keys(after.from_jira ?? {}).sort()).toEqual(["description", "descriptions_ever", "labels_ever", "titles_ever"]);
    // The lift is an ordinary first read: nothing of what was seen is kept.
    expect(after.seen).toBeUndefined();
  });

  test("a restricted read that comes later moves the time forward, and a read in between stays out", async () => {
    const { w, a, row } = await held();
    tick();
    await w.apply(a.source, secret());
    const first = (await row()).external.restricted_at;
    const between = Date.now() + 1000;
    tick(120_000);
    await w.apply(a.source, secret());
    expect((await row()).external.restricted_at).toBeGreaterThan(first);
    expect(await w.apply(a.source, open({ updated: jt(between), summary: "Back in between" }))).toEqual({ skipped: "stale" });
    expect((await row()).title).toBe(restrictedTitle("ENG-7"));
  });
});

describe("whom a restriction cleans a notification for", () => {
  test("the owner and the assignee, whether or not they are on the team, and only a notification of the task itself", async () => {
    const { w, a, task } = await held();
    const [owner, assignee] = await w.t.run(async (ctx: any) => [await ctx.db.insert("users", { name: "Owner", email: "owner@x.dev" }), await ctx.db.insert("users", { name: "Assignee", email: "assignee@x.dev" })]);
    await w.patch(task._id, { user_id: owner, assignee: String(assignee) });
    await w.t.run(async (ctx: any) => {
      const note = (recipient: any, over: Record<string, unknown> = {}) => ctx.db.insert("notifications", { recipient_user_id: recipient, type: "task_assigned", entity_type: "task", entity_id: String(task._id), message: `assigned you to ct-1: ${SECRET}`, read: false, created_at: NOW, ...over });
      await note(owner);
      await note(assignee);
      await note(owner, { entity_type: "doc", message: `a doc about ${SECRET}` });
    });
    tick();
    await w.apply(a.source, secret());
    const found = await notes(w);
    expect(found.filter((n) => n.entity_type === "task").map((n) => n.message)).toEqual([restrictedTitle("ENG-7"), restrictedTitle("ENG-7")]);
    expect(found.find((n) => n.entity_type === "doc").message).toBe(`a doc about ${SECRET}`);
  });
});

describe("what the Jira adapter checks before it writes", () => {
  test("a read that changes the labels is in the task's history, as the title's is", async () => {
    const { w, a } = await held({ labels: ["a"] });
    tick();
    await w.apply(a.source, open({ labels: ["a", "b"] }));
    expect((await w.history()).filter((h) => h.field === "labels").map((h) => [h.actor_type, h.old_value, h.new_value])).toEqual([["system", "a", "a, b"]]);
  });

  test("a status the push could not move is recorded as the status Jira held, for a task that recorded none", async () => {
    const { w, task, row } = await held();
    const { status: _gone, ...seen } = (await row()).external.seen;
    await w.patch(task._id, { status: "in_progress", external: { ...(await row()).external, seen } });
    const fake = fakeJira(alive((c) => (c.method === "GET" && c.path === "/rest/api/3/issue/10001" ? { body: open() } : c.path.endsWith("/transitions") ? { body: { transitions: [] } } : undefined)));
    globalThis.fetch = fake.fetch;
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["status"] });
    expect((await row()).external.seen.status).toBe("1");
  });

  test("a delivery for a source whose site is not the connected one reads nothing and writes nothing", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    await w.t.run(async (ctx: any) => {
      const [install] = await ctx.db.query("app_installations").collect();
      await ctx.db.patch(install._id, { endpoint_enc: await encryptConnectionSecret(serializeEndpoint({ ...CONN.endpoint!, base_url: "https://other.atlassian.net" }), KEY) });
    });
    const fake = fakeJira(alive(() => ({ body: open() })), ["acme.atlassian.net", "other.atlassian.net"]);
    globalThis.fetch = fake.fetch;
    const out = await w.t.action(refs().onJiraDelivery, { source_id: a.source, event: "jira:issue_created", issue_id: "10001", deferred: true });
    expect(out.error).toContain("another Jira site");
    expect(fake.calls.filter((c) => c.path.includes("/issue/"))).toEqual([]);
    expect(await w.tasks()).toEqual([]);
  });
});

describe("what a read of Jira edits of ours, and what a push leaves of Jira's", () => {
  test("a comment of ours that Jira's text replaced is Jira's from then on, and a restriction takes it out", async () => {
    const { w, a, task } = await held();
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: task._id, author: "ana", text: "Sent", comment_type: "note", created_at: NOW, external: { provider: "jira", id: "acme.atlassian.net:9100", ours: true } }); });
    tick();
    await w.apply(a.source, open(), [{ id: "9100", body: adf("HR wrote: list of names"), created: jt(NOW), author: { displayName: "X" } }]);
    tick();
    await w.apply(a.source, secret());
    expect((await w.comments()).map((c) => c.text)).toEqual([]);
  });

  test("an unassign made in Jira while the task is restricted is applied after the lift", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const bob = await w.person(a, "Bob", "bob@acme.dev");
    const MAPPED = { accountId: "acc-bob", emailAddress: "bob@acme.dev", displayName: "Bob" };
    await w.apply(a.source, open({ assignee: MAPPED }));
    const [task] = await w.tasks();
    expect(task.assignee).toBe(String(bob));
    tick();
    await w.apply(a.source, secret({ assignee: MAPPED }));
    for (let i = 0; i < 2; i++) { tick(); await w.apply(a.source, open({ assignee: null })); }
    expect((await w.task(task._id)).assignee).toBeUndefined();
  });

  test("a description edited in Jira since the last read is not overwritten by a push, and the next read brings it in", async () => {
    const { w, a, task, row } = await held();
    // Jira's edit is older than the push, as it is when the person edits here before the read comes: the push must not stamp the field.
    tick();
    const editedAt = jt(Date.now());
    const j = jira({ summary: SECRET, description: adf("Edited in Jira meanwhile"), labels: ["hr"] });
    tick();
    await w.patch(task._id, { description: "Typed here" });
    await w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields: ["description"] });
    expect(j.puts).toEqual([]);
    expect((await row()).external.last_error).toContain("changed in Jira");
    tick();
    await w.apply(a.source, open({ description: adf("Edited in Jira meanwhile"), updated: editedAt }));
    expect((await row()).description).toBe("Edited in Jira meanwhile");
    // The note stays after the read that brings Jira's description in: the edit was not sent, and this is the only place that says so.
    expect((await row()).external.last_error).toContain("changed in Jira");
  });

  test("an edit made while the create runs is sent after the link", async () => {
    const w = await world();
    const a = await w.mk("alpha");
    const id = await w.local(a, { title: "Mine" });
    const created = fakeJira(alive((c) => c.path === "/rest/api/3/project/10000" ? { body: { id: "10000", key: "ENG", issueTypes: [{ id: "1", name: "Task", hierarchyLevel: 0 }] } } : c.method === "POST" && c.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10001", key: "ENG-7" } } : undefined));
    globalThis.fetch = (async (input: any, init: any) => {
      const res = await created.fetch(input, init);
      if (init?.method === "POST" && String(input).endsWith("/issue")) await w.patch(id, { title: "Edited meanwhile" });
      return res;
    }) as typeof fetch;
    await holding(async () => { await w.t.action(internal.issueSync.pushNewTask, { task_id: id }); });
    const sent = (await w.scheduled()).filter((s) => String(s.name).includes("pushTask")).map((s) => s.args[0].fields);
    expect(sent).toEqual([["title"]]);
    expect((await w.task(id)).title).toBe("Edited meanwhile");
  });
});
