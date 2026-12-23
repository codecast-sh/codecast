// What a push stamps, what it does when it finds a level, and what waits across one (issue-sync.md S3, S14).
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { adf } from "./lib/issueProviders/jira.testkit";
import { restrictedTitle } from "./lib/issueRestricted";
import { KEY, NOW, jt } from "./jira.world.testkit";
import { holding, settle } from "./jira.settle.testkit";
import { LEVEL, SECRET, deliver, edit, held, jira, open, push, secret, tick } from "./jiraLift.testkit";

const realFetch = globalThis.fetch;
let log: ReturnType<typeof spyOn>;
beforeEach(() => { process.env.CONNECTION_SECRETS_KEY = KEY; log = spyOn(console, "error").mockImplementation(() => {}); });
afterEach(async () => { await settle(); log.mockRestore(); setSystemTime(); globalThis.fetch = realFetch; delete process.env.CONNECTION_SECRETS_KEY; });

const PLACEHOLDER = restrictedTitle("ENG-7");

describe("a push stamps only what it sent", () => {
  for (const field of ["title", "description"] as const) {
    test(`a ${field} Jira changed first is not overwritten, and the next read brings Jira's in`, async () => {
      const { w, a, task, row } = await held();
      tick();
      const j = jira({ summary: field === "title" ? "Jira new title" : SECRET, description: adf(field === "description" ? "Jira new desc" : "The details"), labels: ["hr"] });
      tick();
      await edit(w, a, task._id, field, "Typed here");
      await push(w, task._id, [field]);
      const refused = (await row()).external;
      expect(j.puts).toHaveLength(0);
      expect(refused.last_error).toContain(`its ${field} changed in Jira`);
      expect(refused.field_ts?.[field]).toBeUndefined();
      tick(15 * 60_000);
      await deliver(w, a);
      await settle();
      const now = await row();
      expect(now[field]).toBe(`Jira new ${field === "title" ? "title" : "desc"}`);
      // A title's note goes with the read that brings Jira's title in. A description's stays: it is the person's only word that their edit was not sent (until it is edited again or a push of it goes through).
      if (field === "title") expect(now.external.last_error).toBeUndefined();
      else expect(now.external.last_error).toContain("its description changed in Jira");
    });
  }

  test("a status no transition reaches and an assignee Jira has no account for are not stamped either", async () => {
    const { w, a, task, row } = await held();
    tick();
    jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], status: { id: "9", name: "Done", statusCategory: { key: "done" } } });
    tick();
    const bob = await w.person(a, "Bob", "bob@example.com");
    await edit(w, a, task._id, "status", "dropped");
    await edit(w, a, task._id, "assignee", String(bob));
    await push(w, task._id, ["status", "assignee"]);
    const external = (await row()).external;
    expect(external.last_error).toBeTruthy();
    expect(external.field_ts?.status).toBeUndefined();
    expect(external.field_ts?.assignee).toBeUndefined();
    tick(15 * 60_000);
    await deliver(w, a);
    await settle();
    expect((await row()).status).not.toBe("dropped");
  });

  test("an assignee Jira lists no account for is not stamped", async () => {
    const { w, a, task, row } = await held();
    tick();
    jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] }, { noAccount: true });
    const bob = await w.person(a, "Bob", "bob@example.com");
    await edit(w, a, task._id, "assignee", String(bob));
    await edit(w, a, task._id, "title", "Typed here");
    await push(w, task._id, ["title", "assignee"]);
    const stamps = (await row()).external.field_ts ?? {};
    expect([typeof stamps.title, stamps.assignee]).toEqual(["number", undefined]);
  });

  test("a description that would lose content in Jira is not sent, and is not stamped", async () => {
    const { w, a, task, row } = await held();
    tick();
    const panel = { version: 1, type: "doc", content: [{ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "A panel Markdown cannot say" }] }] }] };
    const j = jira({ summary: SECRET, description: panel, labels: ["hr"] });
    await edit(w, a, task._id, "description", "Typed here");
    await push(w, task._id, ["description"]);
    const external = (await row()).external;
    expect(j.puts).toHaveLength(0);
    expect(external.last_error).toContain("cannot write back");
    expect(external.field_ts?.description).toBeUndefined();
  });

  test("a field that went out is stamped with the time its push began", async () => {
    const { w, a, task, row } = await held();
    tick();
    jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    await edit(w, a, task._id, "title", "Typed here");
    await push(w, task._id, ["title"]);
    expect((await row()).external.field_ts?.title).toBeGreaterThan(0);
  });
});

describe("a push that finds the level before any read", () => {
  test("takes the task out at once, drops what it was sending, and sends nothing after the lift", async () => {
    const { w, a, task, row } = await held();
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL });
    tick();
    j.f.updated = jt(Date.now());
    await edit(w, a, task._id, "description", "Typed here");
    expect(await push(w, task._id, ["description"])).toEqual({ skipped: "restricted" });
    const hidden = await row();
    expect(hidden.external.restricted).toBe(true);
    expect([hidden.external.held_fields, hidden.external.push_queued, hidden.external.push_lease]).toEqual([undefined, undefined, undefined]);
    expect(hidden.title).toBe(PLACEHOLDER);
    expect(hidden.description).toBe("Typed here");
    // A read fetched before the level (or at its time) is older news than the push found.
    expect(await w.apply(a.source, open({ updated: j.f.updated }))).toEqual({ skipped: "stale" });
    tick();
    delete j.f.security;
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    await settle();
    expect(j.puts).toEqual([]);
    expect((await row()).description).toBe("The details");
    expect((await row()).external.held_fields).toBeUndefined();
  });

  test("a task already lifted at a later time is not taken out by a push that saw an older level", async () => {
    const { w, a, task, row } = await held();
    tick();
    await w.apply(a.source, secret());
    tick();
    await w.apply(a.source, open());
    const lifted = (await row()).external.lifted_at;
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"], security: LEVEL, updated: jt(lifted - 1000) });
    await edit(w, a, task._id, "description", "Typed after");
    await push(w, task._id, ["description"]);
    expect((await row()).external.restricted).toBeUndefined();
    expect(j.puts).toHaveLength(0);
  });
});

describe("labels and comments across a level", () => {
  test("a label Jira dropped while the task was restricted is not put back by the lift", async () => {
    const { w, a, task, row } = await held({ labels: ["hr"] });
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    await edit(w, a, task._id, "labels", ["hr", "p1"]);
    await push(w, task._id, ["labels"]);
    expect(j.f.labels).toContain("p1");
    tick();
    j.f.security = LEVEL;
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    tick();
    delete j.f.security;
    j.f.labels = ["hr"];
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    await settle();
    expect(j.f.labels).toEqual(["hr"]);
    expect((await row()).labels).toEqual(["hr"]);
  });

  test("a label put on while the task was restricted is not sent: the lift brings Jira's labels and the person's is in the history", async () => {
    const { w, a, task, row } = await held({ labels: ["hr"] });
    const j = jira({ summary: SECRET, description: adf("The details"), labels: ["hr"] });
    tick();
    j.f.security = LEVEL;
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    await edit(w, a, task._id, "labels", ["new-here"]);
    tick();
    delete j.f.security;
    j.f.updated = jt(Date.now());
    await deliver(w, a);
    await settle();
    expect(j.puts).toEqual([]);
    expect(j.f.labels).toEqual(["hr"]);
    expect((await row()).labels).toEqual(["hr"]);
    expect((await w.history()).filter((h: any) => h.action === "text_replaced_by_sync" && h.field === "labels").map((h: any) => h.old_value)).toEqual(["new-here"]);
  });

  test("a comment a person wrote while the task was restricted is never sent, by its push or by the lift", async () => {
    const { w, a, task } = await held();
    tick();
    await w.apply(a.source, secret());
    const mine = await w.t.run(async (ctx: any) => await ctx.db.insert("task_comments", { task_id: task._id, author: "Ana", text: "written while restricted", comment_type: "note", created_at: Date.now() + 10 }));
    expect(await w.t.action(internal.issueSync.pushComment, { comment_id: mine })).toEqual({ skipped: "no_external" });
    tick();
    await holding(async () => { await w.apply(a.source, open()); });
    expect((await w.scheduled()).filter((x) => x.name.includes("pushComment"))).toEqual([]);
  });
});

describe("what a read keeps of a person's text", () => {
  test("a person's label is written down only when the read takes it off", async () => {
    const { w, a, task } = await held({ labels: ["hr"] });
    await edit(w, a, task._id, "labels", ["hr", "p1"]);
    tick();
    await w.apply(a.source, open({ labels: ["hr", "p1", "new"] }));
    const kept = () => w.history().then((rows) => rows.filter((h) => h.action === "text_replaced_by_sync" && h.field === "labels"));
    expect(await kept()).toHaveLength(0);
    tick();
    await w.apply(a.source, open({ labels: ["hr"] }));
    expect((await kept()).map((h) => h.old_value)).toEqual(["p1"]);
  });

  test("the placeholder a restricted task carries is no text of a person's: the lift writes no row for it", async () => {
    const { w, a } = await held();
    tick();
    await w.apply(a.source, secret());
    tick();
    await w.apply(a.source, open({ summary: "Lifted title" }));
    expect((await w.history()).filter((h) => h.action === "text_replaced_by_sync")).toHaveLength(0);
  });
});
