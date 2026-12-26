// What the Jira adapter will not do: write a description Jira would lose content from, write to an issue that
// moved to another project, lose the id of an issue it created, or start a pull with a token Jira does not know
// (issue-sync.md S14).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { jiraAdapter } from "./jira";
import { myself } from "./jiraApi";
import { canonicalDescription, labelsSeen, textHash } from "./jiraMapping";
import { CONN, adf, alive, fakeJira, issue, sid, type JiraCall } from "./jira.testkit";
import type { NewTaskInfo, TaskPushInfo } from "./types";

const realFetch = globalThis.fetch;
beforeEach(() => { delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });
afterEach(() => { globalThis.fetch = realFetch; });

const info = (over: Partial<TaskPushInfo> = {}): TaskPushInfo => ({
  external: { provider: "jira", id: sid("10001"), identifier: "ENG-7", project_id: sid("10000") },
  title: "Fix the sync",
  description: "It drops events.",
  status: "open",
  labels: [],
  assignee_cleared: false,
  assignee_emails: [],
  ...over,
});
const writes = (jira: { calls: JiraCall[] }) => jira.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace("/rest/api/3", "")}`);

/** Jira holding one issue with `fields`, taking every write. */
function holding(fields: Record<string, any> = {}, extra: (call: JiraCall) => any = () => undefined) {
  const jira = fakeJira(alive((call) => {
    const mine = extra(call);
    if (mine) return mine;
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: issue({}, fields) };
    if (call.method === "GET" && call.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: [] } };
    if (call.method === "POST" && call.path === "/rest/api/3/issue/10001/comment") return { status: 201, body: { id: "9001" } };
    if (["PUT", "POST"].includes(call.method)) return { status: 204 };
    return undefined;
  }));
  globalThis.fetch = jira.fetch;
  return jira;
}

const panel = { version: 1, type: "doc", content: [{ type: "panel", attrs: { panelType: "info" }, content: [{ type: "paragraph", content: [{ type: "text", text: "Heads up" }] }] }] };
const colored = { version: 1, type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "red", marks: [{ type: "textColor", attrs: { color: "#ff0000" } }] }] }] };
const macro = { version: 1, type: "doc", content: [{ type: "extension", attrs: { extensionType: "com.atlassian.confluence.macro.core", extensionKey: "toc" } }] };

describe("a description Jira holds that Markdown cannot write back", () => {
  for (const [name, held, kind] of [["a panel", panel, "panel"], ["a colour", colored, "textColor"], ["a macro", macro, "extension"]] as const) {
    test(`${name} is left as it is, the note says so, and the title and labels still go`, async () => {
      const jira = holding({ description: held });
      const out: any = await jiraAdapter.pushTask({}, CONN, info({ title: "New title", labels: ["bug"], description: "Rewritten" }), new Set(["title", "labels", "description"]));
      expect(out.pushed).toBe(true);
      expect(out.refused.note).toContain(kind);
      expect(out.refused.note).toContain("ENG-7");
      expect(writes(jira)).toEqual(["PUT /issue/10001"]);
      const body = jira.calls.find((c) => c.method === "PUT")!.body;
      expect(body.fields).toEqual({ summary: "New title" });
      expect(body.update).toEqual({ labels: [{ add: "bug" }] });
    });
  }

  test("a description with nothing to lose is written, and the same push says nothing", async () => {
    const jira = holding({ description: adf("Plain words") });
    expect(await jiraAdapter.pushTask({}, CONN, info({ description: "New **words**" }), new Set(["description"]))).toEqual({ pushed: true, seen: { description: textHash(canonicalDescription("New **words**")) }, replaced: { description: textHash("Plain words") } });
    expect(jira.calls.find((c) => c.method === "PUT")!.body.fields.description.type).toBe("doc");
  });

  test("a description that is only a description to refuse sends nothing at all, and the task is told", async () => {
    const jira = holding({ description: panel });
    const out: any = await jiraAdapter.pushTask({}, CONN, info(), new Set(["description"]));
    expect(out.refused.note).toContain("description");
    expect(writes(jira)).toEqual([]);
  });

  test("a description that was cleared in Jira is empty to write over, not a loss", async () => {
    const jira = holding({ description: null });
    expect(await jiraAdapter.pushTask({}, CONN, info({ description: "Fresh" }), new Set(["description"]))).toEqual({ pushed: true, seen: { description: textHash(canonicalDescription("Fresh")) }, replaced: { description: textHash("") } });
    expect(writes(jira)).toEqual(["PUT /issue/10001"]);
  });
});

describe("an issue that is not in the project it was imported from", () => {
  test("a push is refused before anything is written, whatever it carries", async () => {
    const jira = holding({ project: { id: "10050", key: "OPS", name: "Operations" } });
    const error = await jiraAdapter.pushTask({}, CONN, info({ title: "Edit" }), new Set(["title", "status"])).catch((e) => e);
    expect(String(error.message)).toContain("another Jira project");
    expect(writes(jira)).toEqual([]);
  });

  test("a task already marked gone is skipped without a call, for a push and a comment", async () => {
    const jira = holding();
    const gone = { ...info().external, gone: true };
    expect(await jiraAdapter.pushTask({}, CONN, info({ external: gone }), new Set(["title"]))).toEqual({ skipped: "gone" });
    expect(await jiraAdapter.pushComment(CONN, gone, "hi")).toBeNull();
    expect(jira.calls).toEqual([]);
  });
});

describe("a comment posted from here", () => {
  test("goes out as an internal one, so a customer on a service desk never reads it", async () => {
    const jira = holding();
    await jiraAdapter.pushComment(CONN, info().external, "Our note");
    expect(jira.calls.find((c) => c.method === "POST")!.body.properties).toEqual([{ key: "sd.public.comment", value: { internal: true } }]);
  });
});

describe("an issue created at Jira is never lost", () => {
  const source = { provider: "jira" as const, kind: "jira_project", external_id: sid("10000"), external_key: "ENG", user_id: "u" as any };
  const fresh = (over: Partial<NewTaskInfo> = {}): NewTaskInfo => ({ title: "New thing", description: "Body", status: "in_progress", labels: [], assignee_emails: [], ...over });
  const types = (list: any[]) => (call: JiraCall) => (call.path === "/rest/api/3/project/10000" ? { body: { id: "10000", issueTypes: list } } : undefined);
  const created = (call: JiraCall) => (call.method === "POST" && call.path === "/rest/api/3/issue" ? { status: 201, body: { id: "10001", key: "ENG-7" } } : undefined);

  test("the create ends with the id: no status move stands between it and the link, only one read of the status that cannot stop it, and the status is left to a push", async () => {
    const jira = holding({}, (call) => created(call) ?? types([{ id: "3", name: "Task", hierarchyLevel: 0 }])(call));
    const out: any = await jiraAdapter.createIssue({}, CONN, source, fresh({ description: "Body", labels: ["x"], assignee_emails: [] }));
    expect(out.issue).toMatchObject({ provider: "jira", id: sid("10001"), identifier: "ENG-7", team_key: "ENG", project_id: sid("10000"), title: "New thing", labels: ["x"] });
    expect(out.then).toEqual(["status"]);
    expect(jira.calls.map((c) => `${c.method} ${c.path.replace("/rest/api/3", "")}`).filter((c) => !c.endsWith("/myself"))).toEqual(["GET /project/10000", "POST /issue", "GET /issue/10001"]);
    // What the create wrote is what the task has seen there, so the first read is no edit.
    expect(out.issue.seen).toMatchObject({ title: textHash("New thing"), labels: labelsSeen(["x"]) });
    // A status of "open" is what a new issue has: nothing is left to push.
    const open: any = await jiraAdapter.createIssue({}, CONN, source, fresh({ status: "open" }));
    expect(open.then).toBeUndefined();
  });

  test("the type is a base-level one that is no sub-task, and the one called Task when there is one", async () => {
    const pick = async (list: any[]) => {
      const jira = holding({}, (call) => created(call) ?? types(list)(call));
      const out: any = await jiraAdapter.createIssue({}, CONN, source, fresh({ status: "open" }));
      return out.skipped ?? jira.calls.find((c) => c.method === "POST" && c.path === "/rest/api/3/issue")!.body.fields.issuetype.id;
    };
    // A project with an Epic, a Story and a Sub-task and no Task: the Story, never the Epic above it or the Sub-task under it.
    expect(await pick([{ id: "1", name: "Epic", hierarchyLevel: 1 }, { id: "5", name: "Sub-task", subtask: true, hierarchyLevel: -1 }, { id: "2", name: "Story", hierarchyLevel: 0 }])).toBe("2");
    expect(await pick([{ id: "2", name: "Story", hierarchyLevel: 0 }, { id: "3", name: "Task", hierarchyLevel: 0 }])).toBe("3");
    expect(await pick([{ id: "1", name: "Epic", hierarchyLevel: 1 }, { id: "5", name: "Sub-task", subtask: true }])).toBe("no_issue_type");
  });
});

describe("a token Jira does not know", () => {
  test("myself says who the token is, and a 200 with nobody in it is a 401 in our words", async () => {
    globalThis.fetch = fakeJira(() => ({ body: {} })).fetch;
    const error = await myself(CONN).catch((e) => e);
    expect(error.status).toBe(401);
    expect(error.message).toMatch(/\b401\b/);
    globalThis.fetch = fakeJira(() => ({ body: { accountId: "acc1" } })).fetch;
    expect(await myself(CONN)).toMatchObject({ accountId: "acc1" });
  });

  test("a pull whose token is dead reads nothing and applies nothing, though the search would have answered with an empty page", async () => {
    const jira = fakeJira((call) => (call.path === "/rest/api/3/myself" ? { status: 401, text: "no" } : { body: { issues: [], isLast: true } }));
    globalThis.fetch = jira.fetch;
    const error = await jiraAdapter.pull(CONN, { provider: "jira", kind: "jira_project", external_id: sid("10000"), user_id: "u" as any } as any, { since: Date.now() - 60_000, resume: {}, maxPages: 3 }, async () => {}).catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
    expect(jira.calls.some((c) => c.path.includes("search"))).toBe(false);
  });

  test("a pull whose answer for who the token is has nobody in it is refused the same way", async () => {
    const jira = fakeJira(() => ({ body: { issues: [], isLast: true } }));
    globalThis.fetch = jira.fetch;
    const error = await jiraAdapter.pull(CONN, { provider: "jira", kind: "jira_project", external_id: sid("10000"), user_id: "u" as any } as any, { resume: {}, maxPages: 1 }, async () => {}).catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
    expect(jira.calls.some((c) => c.path.includes("search"))).toBe(false);
  });
});

describe("the issues we hold that Jira moved to another project", () => {
  const ctxFor = (held: Array<{ id: string; project_id?: string }>) => {
    const gone: any[] = [];
    return {
      gone,
      ctx: {
        runMutation: async (_ref: unknown, args: any) => {
          if (args.issue_id === undefined) return held;
          gone.push(args);
          return { applied: true };
        },
      },
    };
  };
  const source = { _id: "src1", provider: "jira", external_id: sid("10000"), user_id: "u" } as any;

  test("the ones a search outside the project finds are applied as gone, and the others are left", async () => {
    const jira = fakeJira(alive((call) => ({ body: { issues: String(call.body?.jql).includes("project != 10000") ? [{ id: "10002", key: "OPS-1", fields: { project: { id: "10050" } } }] : [], isLast: true } })));
    globalThis.fetch = jira.fetch;
    const { ctx, gone } = ctxFor([{ id: sid("10001"), project_id: sid("10000") }, { id: sid("10002"), project_id: sid("10000") }]);
    await jiraAdapter.afterPull!(ctx as any, CONN, source);
    const search = jira.calls.find((c) => c.path === "/rest/api/3/search/jql")!;
    expect(search.body.jql).toBe("id in (10001,10002) AND project != 10000");
    expect(gone).toEqual([{ source_id: "src1", issue_id: sid("10002"), project_id: sid("10000") }]);
  });

  test("a project with more tasks than a page holds is asked in pages of 50", async () => {
    const jira = fakeJira(alive(() => ({ body: { issues: [], isLast: true } })));
    globalThis.fetch = jira.fetch;
    const held = Array.from({ length: 120 }, (_, i) => ({ id: sid(String(20000 + i)), project_id: sid("10000") }));
    await jiraAdapter.afterPull!(ctxFor(held).ctx as any, CONN, source);
    const asked = jira.calls.filter((c) => c.path === "/rest/api/3/search/jql").map((c) => String(c.body.jql).split(",").length);
    expect(asked).toEqual([50, 50, 20]);
  });

  test("nothing held asks nothing", async () => {
    const jira = fakeJira(alive(() => ({ body: {} })));
    globalThis.fetch = jira.fetch;
    await jiraAdapter.afterPull!(ctxFor([]).ctx as any, CONN, source);
    expect(jira.calls).toEqual([]);
  });
});
