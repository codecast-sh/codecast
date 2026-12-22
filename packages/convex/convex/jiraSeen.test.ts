// What a Jira push records of what Jira holds (`external.seen`, issue-sync.md S14) and how a read uses it: a field Jira still
// holds as we last saw it brings nothing new, so a local edit that never got there (a rate limit, a refused status) stays ours,
// and a field Jira really moved applies. Title, description, status, labels and assignee, on the real write path (applyRemote,
// pushTask, stampPushed) with Jira's own normalizer, as Kaneo's are in kaneoSeen.test.ts.
import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { internal } from "./_generated/api";
import { dropUnmoved } from "./lib/issueMapping";
import { pushesInOrder } from "./lib/pushLease";
import { canonicalDescription, labelsSeen, textHash } from "./lib/issueProviders/jiraMapping";
import { adf, alive, fakeJira, issue, transition } from "./lib/issueProviders/jira.testkit";
import { KEY, NOW, jt, world } from "./jira.world.testkit";
import { settle } from "./jira.settle.testkit";

const realFetch = globalThis.fetch;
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

const BOB = { accountId: "acc-bob", emailAddress: "bob@acme.dev", displayName: "Bob" };
const TODO = { id: "1", name: "To Do", statusCategory: { key: "new" } };
const DOING = { id: "s-31", name: "In Progress", statusCategory: { key: "indeterminate" } };
const DONE = { id: "s-41", name: "Done", statusCategory: { key: "done" } };

/** A Jira that holds one issue, takes the writes a push makes, and fails the ones a test names. */
function jira(opts: { init?: Record<string, any>; fail?: (c: { method: string; path: string; body: any }) => boolean; held?: Promise<void>; holdOn?: (c: { method: string }) => boolean } = {}) {
  const f: Record<string, any> = { status: TODO, ...(opts.init ?? {}) };
  const state = { fields: f, puts: [] as any[], posts: [] as any[], accepted: [] as string[] };
  let first = true;
  const fake = fakeJira(alive((c) => {
    if (c.path === "/rest/api/3/user/assignable/search") return { body: [{ accountId: "acc-ada", emailAddress: "ada@acme.dev" }] };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001") return { body: issue({}, { ...f, updated: jt(Date.now()) }) };
    if (c.method === "GET" && c.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: [transition("31", "Start", "In Progress", "indeterminate"), transition("41", "Finish", "Done", "done")] } };
    if (opts.fail?.({ method: c.method, path: c.path, body: c.body })) return { status: 429, body: {} };
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001/assignee") { state.accepted.push("assignee"); f.assignee = c.body.accountId ? { accountId: c.body.accountId, emailAddress: "ada@acme.dev" } : null; return { status: 204 }; }
    if (c.method === "PUT" && c.path === "/rest/api/3/issue/10001") {
      state.puts.push(c.body);
      if (c.body.fields?.summary !== undefined) { f.summary = c.body.fields.summary; state.accepted.push("title"); }
      if (c.body.update?.labels) {
        const cur = new Set<string>(f.labels ?? []);
        for (const op of c.body.update.labels) op.add ? cur.add(op.add) : cur.delete(op.remove);
        f.labels = [...cur];
        state.accepted.push("labels");
      }
      return { status: 204 };
    }
    if (c.method === "POST" && c.path === "/rest/api/3/issue/10001/transitions") {
      state.posts.push(c.body);
      f.status = c.body.transition.id === "31" ? DOING : DONE;
      state.accepted.push("status");
      return { status: 204 };
    }
    return undefined;
  }));
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (opts.held && first && String(init?.method ?? "GET") === "PUT" && url.pathname === "/rest/api/3/issue/10001") {
      first = false;
      const out = await fake.fetch(input, init);
      await opts.held;
      return out;
    }
    return await fake.fetch(input, init);
  }) as typeof fetch;
  return { state, calls: fake.calls };
}

/** A task imported from the issue Jira holds now, with a person in the team who Jira can assign. */
async function imported(over: Record<string, any> = {}) {
  const w = await world();
  const a = await w.mk("alpha");
  await w.person(a, "Ada", "ada@acme.dev");
  await w.person(a, "Bob", "bob@acme.dev");
  const raw = () => issue({}, { updated: jt(Date.now()), ...over });
  await w.apply(a.source, raw());
  const [task] = await w.tasks();
  const push = (fields: string[]) => w.t.action(internal.issueSync.pushTask, { task_id: task._id, fields });
  const edit = (p: Record<string, any>) => w.patch(task._id, p);
  const row = async () => await w.task(task._id);
  return { w, a, task, push, edit, row, raw };
}

describe("a push records what Jira holds, and the first read does too", () => {
  test("the first read stores a digest per field, never the text", async () => {
    const { row } = await imported();
    const seen = (await row()).external.seen;
    expect(Object.keys(seen).sort()).toEqual(["assignee", "description", "labels", "status", "title"]);
    expect(seen.status).toBe("1");
    expect(seen.title).toBe(textHash("Fix the sync"));
    expect(JSON.stringify(seen)).not.toContain("Fix the sync");
  });

  test("a push returns what went through, and the task holds it", async () => {
    const { push, edit, row } = await imported();
    const j = jira();
    await edit({ title: "Renamed", status: "in_progress", labels: ["bug"] });
    await push(["title", "status", "labels"]);
    const seen = (await row()).external.seen;
    expect(seen.title).toBe(textHash("Renamed"));
    expect(seen.status).toBe("s-31");
    expect(seen.labels).toBe(labelsSeen(["bug"]));
    expect(j.state.accepted.sort()).toEqual(["labels", "status", "title"]);
  });

  test("a description and an assignee that went are recorded the way Jira will give them back", async () => {
    const { w, edit, row, push } = await imported();
    jira();
    const ada = (await w.t.run(async (ctx: any) => (await ctx.db.query("users").collect()) as any[])).find((u) => u.email === "ada@acme.dev");
    await edit({ description: "Written here", assignee: ada._id });
    await push(["description", "assignee"]);
    const seen = (await row()).external.seen;
    expect(seen.description).toBe(textHash(canonicalDescription("Written here")));
    expect(seen.assignee).toBe("acc-ada");
  });
});

describe("an assignee cleared here", () => {
  test("is recorded as held by nobody, so the same person assigned again in Jira reads as a change", async () => {
    const { w, a, task, edit, row, push } = await imported({ assignee: BOB });
    const bob = (await w.t.run(async (ctx: any) => (await ctx.db.query("users").collect()) as any[])).find((u) => u.email === "bob@acme.dev");
    expect((await row()).assignee).toBe(String(bob._id));
    const j = jira({ init: { assignee: BOB } });
    await edit({ assignee: undefined });
    await push(["assignee"]);
    expect(j.state.accepted).toEqual(["assignee"]);
    expect((await row()).external.seen.assignee).toBe("");
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { assignee: BOB, updated: jt(Date.now()) }));
    expect((await row()).assignee).toBe(String(bob._id));
    expect(task._id).toBeDefined();
  });
});

describe("a write that never reached Jira stays ours when a comment makes Jira send the issue again", () => {
  const kinds: { name: string; field: string; edit: Record<string, any>; fail: (c: { method: string; path: string; body: any }) => boolean; held: () => (r: any) => unknown }[] = [
    { name: "title", field: "title", edit: { title: "Local title" }, fail: (c) => c.method === "PUT" && c.path.endsWith("/10001"), held: () => (r) => r.title },
    { name: "labels", field: "labels", edit: { labels: ["local"] }, fail: (c) => c.method === "PUT" && c.path.endsWith("/10001"), held: () => (r) => r.labels },
    { name: "assignee", field: "assignee", edit: { assignee: "ada" }, fail: (c) => c.path.endsWith("/assignee"), held: () => (r) => r.assignee },
    { name: "status", field: "status", edit: { status: "in_progress" }, fail: (c) => c.method === "POST" && c.path.endsWith("/transitions"), held: () => (r) => r.status },
    { name: "description", field: "description", edit: { description: "Local words" }, fail: (c) => c.method === "PUT" && c.path.endsWith("/10001"), held: () => (r) => r.description },
  ];
  for (const k of kinds) {
    test(`a 429 on the ${k.name} write, the comment webhook after it, then the retry`, async () => {
      // Jira has Bob on the issue, and the person hands it to Ada: a read that still shows Bob must not hand it back.
      const start = k.field === "assignee" ? { assignee: BOB } : {};
      const { w, a, task, push, edit, row, raw } = await imported(start);
      let broken = true;
      jira({ init: start, fail: (c) => broken && k.fail(c) });
      const ada = (await w.t.run(async (ctx: any) => (await ctx.db.query("users").collect()) as any[])).find((u) => u.email === "ada@acme.dev");
      const patch = k.field === "assignee" ? { assignee: ada._id } : k.edit;
      await edit(patch);
      const before = k.held()(await row());
      await push([k.field]);
      expect((await row()).external.last_error).toBeDefined();
      // A comment moves Jira's update time. Jira's fields are as they were when we last looked.
      setSystemTime(Date.now() + 60_000);
      await w.apply(a.source, raw());
      expect(k.held()(await row())).toEqual(before);
      // The retry goes out and lands.
      broken = false;
      await push([k.field]);
      expect((await row()).external.last_error).toBeUndefined();
      expect(k.held()(await row())).toEqual(before);
      expect(task._id).toBeDefined();
    });
  }

  test("what Jira holds when it really moved off what we saw applies, over ours (both sides changed: Jira wins, as on Kaneo)", async () => {
    const { w, a, edit, row, push } = await imported();
    jira({ fail: (c) => c.method === "PUT" });
    await edit({ title: "Local title" });
    await push(["title"]);
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Retitled in Jira", updated: jt(Date.now()) }));
    expect((await row()).title).toBe("Retitled in Jira");
  });
});

describe("a push that did part of its work records only that part", () => {
  test("a title that went and a status the workflow refused: seen holds the title, and the status is not taken for Jira's", async () => {
    const { w, a, edit, row, push } = await imported();
    // The workflow has no way to Done from To Do here.
    const j = jira();
    const orig = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/transitions") && String(init?.method ?? "GET") === "GET") return new Response(JSON.stringify({ transitions: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
      return await orig(input, init);
    }) as typeof fetch;
    await edit({ title: "Renamed", status: "done" });
    await push(["title", "status"]);
    const now = await row();
    expect(now.external.seen.title).toBe(textHash("Renamed"));
    expect(now.external.seen.status).toBe("1");
    expect(now.external.last_error).toBeTruthy();
    expect(j.state.accepted).toEqual(["title"]);
    // Jira still shows To Do: the read leaves our Done where it is.
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Renamed", updated: jt(Date.now()) }));
    expect((await row()).status).toBe("done");
  });
});

describe("an In review that the workflow cannot hold", () => {
  test("it is recorded so a reconcile keeps it, and a real status change in Jira afterwards still arrives", async () => {
    const { w, a, edit, row, push, raw } = await imported();
    jira();
    await edit({ status: "in_review" });
    await push(["status"]);
    expect((await row()).external.seen.status).toBe("s-31");
    // The reconcile reads Jira as In Progress: the task stays In review.
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { status: DOING, updated: jt(Date.now()) }));
    expect((await row()).status).toBe("in_review");
    // Someone finishes it in Jira.
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { status: DONE, updated: jt(Date.now()) }));
    expect((await row()).status).toBe("done");
    expect(raw).toBeDefined();
  });
});

describe("a row from before there was anything recorded", () => {
  test("a Jira task with no seen applies a newer read as it always did", async () => {
    const { w, a, task, row } = await imported();
    const ext = { ...(await row()).external };
    delete ext.seen;
    await w.patch(task._id, { external: ext });
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Renamed in Jira", updated: jt(Date.now()) }));
    expect((await row()).title).toBe("Renamed in Jira");
  });

  test("a diff with no record on either side is left whole, so Linear, GitHub and old rows read as before", () => {
    const diff = { title: "a", status: "done" } as any;
    const kept = dropUnmoved({ ...diff }, { external: {} } as any, { seen: undefined } as any);
    expect(kept).toEqual(diff);
    expect(dropUnmoved({ ...diff }, { external: { seen: { title: "x" } } } as any, {} as any)).toEqual(diff);
    expect(dropUnmoved({ ...diff }, { external: {} } as any, { seen: { title: "x" } } as any)).toEqual(diff);
  });
});

describe("two pushes at once", () => {
  const until = async (done: () => boolean | Promise<boolean>, what: string) => {
    for (const end = performance.now() + 5_000; !(await done()); ) {
      if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  /** The follow-up push the lease holder schedules when it ends, run to its end. */
  const settle = async (t: any) => {
    const immediate = async () => (await t.run(async (ctx: any) => await ctx.db.system.query("_scheduled_functions").collect()))
      .filter((f: any) => f.scheduledTime <= f._creationTime + 1_000 && (f.state.kind === "pending" || f.state.kind === "inProgress")).length;
    await until(async () => { await t.finishInProgressScheduledFunctions(); return (await immediate()) === 0; }, "the follow-up push");
  };

  test("Jira takes the lease: the second push queues behind the first, and the echo of the first, read before it is stamped, cannot undo the newer edit", async () => {
    expect(pushesInOrder("jira")).toBe(true);
    const { w, a, task, edit, row, push } = await imported();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const j = jira({ held });
    await edit({ title: "B" });
    const one = push(["title"]);
    await until(() => j.state.puts.length > 0, "the first PUT to land");
    await edit({ title: "C" });
    expect(await push(["title"])).toEqual({ skipped: "queued" });
    // A delivery reads Jira now: it shows B, the push's own value, with a newer time.
    await w.apply(a.source, issue({}, { summary: "B", updated: jt(Date.now() + 1000) }));
    expect((await row()).title).toBe("C");
    release();
    await one;
    await settle(w.t);
    expect((await row()).title).toBe("C");
    expect(j.state.fields.summary).toBe("C");
    expect((await row()).external.seen.title).toBe(textHash("C"));
    expect(task._id).toBeDefined();
  });
});

describe("a title and a status changed together", () => {
  test("the read the title write causes, before the status moves, does not put the old status back", async () => {
    const { w, a, edit, row, push } = await imported();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const j = jira({ held });
    await edit({ title: "Renamed", status: "in_progress" });
    const one = push(["title", "status"]);
    for (const end = performance.now() + 5_000; j.state.puts.length === 0 && performance.now() < end; ) await new Promise((r) => setTimeout(r, 5));
    // Jira's webhook for the title write: the new title, the old status, a newer time.
    await w.apply(a.source, issue({}, { summary: "Renamed", status: TODO, updated: jt(Date.now() + 1000) }));
    expect((await row()).status).toBe("in_progress");
    release();
    await one;
    expect(j.state.fields.status.id).toBe("s-31");
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Renamed", status: DOING, updated: jt(Date.now()) }));
    const now = await row();
    expect([now.status, now.title, now.external.seen.status]).toEqual(["in_progress", "Renamed", "s-31"]);
  });
});

describe("a description edited in Jira that a push has not read", () => {
  const panel = { version: 1, type: "doc", content: [{ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Edited in Jira" }] }] }] };

  test("a push of the title alone does not record it as known: the next read brings it in", async () => {
    const { w, a, edit, row, push } = await imported({ description: adf("Old words") });
    jira({ init: { description: panel } });
    await edit({ title: "Local title" });
    await push(["title"]);
    expect((await row()).external.seen.description).toBe(textHash("Old words"));
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { summary: "Local title", description: panel, updated: jt(Date.now()) }));
    const now = await row();
    expect(now.description).toContain("Edited in Jira");
    expect(now.external.last_error ?? "").not.toContain("panel");
  });

  test("a description we hold that Jira would not take still stays ours, with its note, while Jira holds what we last saw", async () => {
    const { w, a, edit, row, push } = await imported({ description: panel });
    jira({ init: { description: panel } });
    await edit({ description: "My own words" });
    await push(["description"]);
    expect((await row()).external.last_error).toContain("panel");
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { description: panel, updated: jt(Date.now()) }));
    expect((await row()).description).toBe("My own words");
  });

  test("a task that has recorded no description yet takes the one Jira holds at a refused push", async () => {
    const { w, edit, row, push, task } = await imported({ description: panel });
    jira({ init: { description: panel } });
    const ext = { ...(await row()).external };
    delete ext.seen;
    await w.patch(task._id, { external: ext });
    await edit({ description: "My own words" });
    await push(["description"]);
    expect((await row()).external.seen.description).toBeDefined();
  });
});

describe("a read that only records a field", () => {
  test("a field the record holds nothing of, that we wrote, is recorded and not applied over our value", () => {
    const task = { external: { seen: { title: "t" }, field_ts: { status: 5 } }, status: "in_progress" } as any;
    const issue = { seen: { title: "t", status: "1" } } as any;
    expect(dropUnmoved({ status: "open" } as any, task, issue)).toEqual({});
    // With no local write behind it, the same field applies as it always did.
    expect(dropUnmoved({ status: "open" } as any, { ...task, external: { ...task.external, field_ts: {} } }, issue)).toEqual({ status: "open" });
    // And once it is recorded, a move of it applies.
    expect(dropUnmoved({ status: "done" } as any, { ...task, external: { seen: { status: "1" }, field_ts: { status: 5 } } }, { seen: { status: "s-41" } } as any)).toEqual({ status: "done" });
  });
});

describe("a push that finds nothing to write", () => {
  test("a status already in the category wanted is recorded, not skipped", async () => {
    const { edit, row, push } = await imported();
    jira();
    await edit({ status: "open" });
    expect(await push(["status"])).toEqual({ pushed: ["status"] });
    expect((await row()).external.seen.status).toBe("1");
    expect(adf).toBeDefined();
  });
});

describe("labels go out as what was added and what was removed since Jira was last seen", () => {
  test("a label someone added in Jira meanwhile is not taken off, now or by the edit after the read that brings it in", async () => {
    const { w, a, edit, row, push } = await imported({ labels: ["old"] });
    const j = jira({ init: { labels: ["old", "from-jira"] } });
    await edit({ labels: ["bug"] });
    await push(["labels"]);
    expect(j.state.puts[0].fields).toEqual({});
    expect(j.state.puts[0].update.labels).toEqual([{ add: "bug" }, { remove: "old" }]);
    expect(j.state.fields.labels.sort()).toEqual(["bug", "from-jira"]);
    // What is recorded is what we hold, so Jira's extra label is news to the next read, which brings it in.
    expect((await row()).external.seen.labels).toBe(labelsSeen(["bug"]));
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { labels: ["bug", "from-jira"], updated: jt(Date.now()) }));
    expect((await row()).labels.sort()).toEqual(["bug", "from-jira"]);
    // The next edit sends only what it adds: the label from Jira is ours now and is not taken off.
    await edit({ labels: [...(await row()).labels, "second"] });
    await push(["labels"]);
    expect(j.state.puts[1].update.labels).toEqual([{ add: "second" }]);
    expect(j.state.fields.labels.sort()).toEqual(["bug", "from-jira", "second"]);
  });

  test("a label removed in Jira meanwhile is gone from the task after the read, and the next edit does not put it back", async () => {
    const { w, a, edit, row, push } = await imported({ labels: ["a", "b"] });
    const j = jira({ init: { labels: ["a"] } });
    await edit({ labels: ["a", "b", "c"] });
    await push(["labels"]);
    expect(j.state.puts[0].update.labels).toEqual([{ add: "c" }]);
    expect(j.state.fields.labels.sort()).toEqual(["a", "c"]);
    setSystemTime(Date.now() + 60_000);
    await w.apply(a.source, issue({}, { labels: ["a", "c"], updated: jt(Date.now()) }));
    expect((await row()).labels.sort()).toEqual(["a", "c"]);
    await edit({ labels: ["a", "c", "d"] });
    await push(["labels"]);
    expect(j.state.puts[1].update.labels).toEqual([{ add: "d" }]);
    expect(j.state.fields.labels.sort()).toEqual(["a", "c", "d"]);
  });

  test("a label with a space goes out with a hyphen, as before", async () => {
    const { edit, push } = await imported();
    const j = jira();
    await edit({ labels: ["needs review"] });
    await push(["labels"]);
    expect(j.state.puts[0].update.labels).toEqual([{ add: "needs-review" }]);
  });

  test("a task with no record compares with what Jira shows now, so what Jira has and ours lacks goes, as the whole set did before", async () => {
    const { w, task, edit, push } = await imported({ labels: ["old"] });
    const j = jira({ init: { labels: ["old", "from-jira"] } });
    const ext = { ...(await w.task(task._id)).external };
    delete ext.seen;
    await w.patch(task._id, { external: ext });
    await edit({ labels: ["old", "bug"] });
    await push(["labels"]);
    expect(j.state.puts[0].update.labels).toEqual([{ add: "bug" }, { remove: "from-jira" }]);
    expect(j.state.fields.labels.sort()).toEqual(["bug", "old"]);
  });

  test("nothing to add or remove sends no write", async () => {
    const { edit, push } = await imported({ labels: ["bug"] });
    const j = jira({ init: { labels: ["bug"] } });
    await edit({ labels: ["bug"] });
    await push(["labels"]);
    expect(j.state.puts).toEqual([]);
  });
});
