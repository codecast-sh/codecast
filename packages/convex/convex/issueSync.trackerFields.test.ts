// The fields a synced task's tracker has that a task does not (issue-sync.md S14): each provider's payload to
// values, what a webhook that lacks a field means, a cleared field, an older event after a newer one, a second
// identical read, who may read them, and what deleting the task takes with it. Payload shapes follow the
// providers' own schemas (see lib/issueProviders/trackerFieldValues).
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { normalizeGithubIssue, normalizeLinearIssue } from "./lib/issueMapping";
import { normalizeKaneoTask } from "./lib/issueProviders/kaneoMapping";
import { COLUMNS, task as kaneoTask } from "./lib/issueProviders/kaneo.testkit";
import { FIELDS_VERSION, mergeTrackerFields, reconcileSince, writeTrackerFields } from "./lib/trackerFields";
import { webTrackerFields } from "./taskMining";
import { finishPull, markSourceSynced } from "./issueSync";
import { adminDeleteTask } from "./tasks";
import { fetchIssuesPage } from "./linearApi";
import { ADA, LINEAR_ISSUE_CREATE, SOURCE, TASK, apply, engineCtx, sameIssue } from "./issueSync.testkit";
import { adapterFor } from "./lib/issueProviders";

const LINEAR_FIELDS = {
  cycle: { id: "c1", name: null, number: 12 },
  estimate: 5,
  project: { id: "project_xyz", name: "Sync engine", url: "https://linear.app/acme/project/sync-engine" },
  projectMilestone: { id: "m1", name: "Beta" },
  dueDate: "2026-12-31",
};
const linearIssue = (over: Record<string, any> = {}, at = "2026-09-01T11:00:00.000Z") => sameIssue({ ...LINEAR_FIELDS, ...over, updatedAt: at });
const heldOf = (w: ReturnType<typeof engineCtx>) => (w.tables.task_tracker_fields[0]?.fields ?? []).map((f: any) => [f.key, f.text ?? f.number ?? f.date, f.url]);

function world(rows: any[] = []) {
  return engineCtx({
    tasks: [structuredClone(TASK)], issue_sync_sources: [SOURCE], users: [ADA], task_history: [], task_comments: [], task_tracker_fields: rows,
  });
}

describe("a provider's payload to values", () => {
  test("Linear: cycle, estimate, project, milestone and due date, from a webhook or a pull node", () => {
    const issue = normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, ...LINEAR_FIELDS });
    expect(issue.fields).toEqual({
      cycle: { key: "cycle", type: "choice", text: "#12" },
      estimate: { key: "estimate", type: "number", number: 5 },
      project: { key: "project", type: "link", text: "Sync engine", url: "https://linear.app/acme/project/sync-engine" },
      project_milestone: { key: "project_milestone", type: "choice", text: "Beta" },
      due_date: { key: "due_date", type: "date", date: "2026-12-31" },
    });
  });
  test("Linear: a cycle with a name shows the name", () => {
    expect(normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, cycle: { id: "c", name: "Autumn", number: 3 } }).fields?.cycle?.text).toBe("Autumn");
  });
  test("GitHub: milestone with its address, and the issue type, from a list row or a webhook issue", () => {
    const row = { id: 1, node_id: "I_1", number: 5, title: "t", state: "open", html_url: "https://github.com/acme/w/issues/5", milestone: { title: "v2", html_url: "https://github.com/acme/w/milestone/2", due_on: "2027-01-01T00:00:00Z" }, type: { id: 9, name: "Bug" } };
    expect(normalizeGithubIssue(row, "acme/w").fields).toEqual({
      milestone: { key: "milestone", type: "link", text: "v2", url: "https://github.com/acme/w/milestone/2" },
      issue_type: { key: "issue_type", type: "choice", text: "Bug" },
    });
  });
  test("Kaneo: start and due date, as the board row sends them", () => {
    const issue = normalizeKaneoTask(kaneoTask({ startDate: "2026-12-01T00:00:00.000Z", dueDate: "2026-12-31T00:00:00.000Z" }), { projectId: "p", columns: COLUMNS });
    expect(issue.fields).toEqual({
      start_date: { key: "start_date", type: "date", date: "2026-12-01T00:00:00.000Z" },
      due_date: { key: "due_date", type: "date", date: "2026-12-31T00:00:00.000Z" },
    });
  });
});

describe("a payload that lacks a field, or carries it empty", () => {
  test("a key that is not there says nothing; null clears (Linear, GitHub, Kaneo)", () => {
    expect(normalizeLinearIssue(LINEAR_ISSUE_CREATE.data).fields).toEqual({});
    expect(normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, cycle: null, estimate: null, project: null, projectMilestone: null, dueDate: null }).fields).toEqual({
      cycle: null, estimate: null, project: null, project_milestone: null, due_date: null,
    });
    expect(normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, cycleId: null }).fields).toEqual({ cycle: null });
    // an id alone names something that cannot be shown: it says nothing
    expect(normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, cycleId: "c1" }).fields).toEqual({});
    expect(normalizeGithubIssue({ number: 1, state: "open" }, "a/b").fields).toEqual({});
    expect(normalizeGithubIssue({ number: 1, state: "open", milestone: null, type: null }, "a/b").fields).toEqual({ milestone: null, issue_type: null });
    expect(normalizeKaneoTask(kaneoTask({}), { projectId: "p" }).fields).toEqual({});
    expect(normalizeKaneoTask(kaneoTask({ dueDate: null }), { projectId: "p" }).fields).toEqual({ due_date: null });
  });
  test("a value this build cannot read leaves the old one, it does not clear it", () => {
    expect(normalizeKaneoTask(kaneoTask({ dueDate: "soon" }), { projectId: "p" }).fields).toEqual({});
    expect(normalizeGithubIssue({ number: 1, state: "open", milestone: { title: "   " } }, "a/b").fields).toEqual({});
  });
  test("a web address that is not one is dropped, the text stays", () => {
    const fields = normalizeGithubIssue({ number: 1, state: "open", milestone: { title: "v2", html_url: "javascript:alert(1)" } }, "a/b").fields;
    expect(fields?.milestone).toEqual({ key: "milestone", type: "link", text: "v2" });
  });
  test("merging: a missing key keeps, null removes, a value replaces, and unknown keys never land", () => {
    const held = mergeTrackerFields("linear", [], normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, ...LINEAR_FIELDS }).fields!);
    expect(held.map((f) => f.key)).toEqual(["cycle", "estimate", "project", "project_milestone", "due_date"]);
    const next = mergeTrackerFields("linear", held, { estimate: null, due_date: { key: "due_date", type: "date", date: "2027-01-02" }, bogus: { key: "bogus", type: "text", text: "x" } });
    expect(next.map((f) => [f.key, f.date ?? f.text ?? f.number])).toEqual([["cycle", "#12"], ["project", "Sync engine"], ["project_milestone", "Beta"], ["due_date", "2027-01-02"]]);
  });
});

describe("what the engine writes", () => {
  test("a read writes the row, and a second identical read writes nothing", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue() });
    expect(heldOf(w).map((f: any) => f[0])).toEqual(["cycle", "estimate", "project", "project_milestone", "due_date"]);
    const writes = w.db._inserted.length + w.db._patched.length;
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue() });
    expect(w.db._inserted.length + w.db._patched.length).toBe(writes);
    expect(w.tables.task_tracker_fields).toHaveLength(1);
  });
  test("a newer read of the same values on the provider's clock moves the row's time and nothing else", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue() });
    const before = w.tables.task_tracker_fields[0];
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue({}, "2026-09-02T11:00:00.000Z") });
    expect(w.tables.task_tracker_fields[0].fields).toEqual(before.fields);
    expect(w.tables.task_tracker_fields[0].remote_updated_at).toBe(Date.parse("2026-09-02T11:00:00.000Z"));
  });
  test("a read stamped by the moment of the read writes nothing for an unchanged task, however often it comes", async () => {
    expect(adapterFor("kaneo").fieldClock).toBe("read");
    expect(adapterFor("linear").fieldClock).toBe("provider");
    expect(adapterFor("github").fieldClock).toBe("provider");
    const w = engineCtx({ task_tracker_fields: [] });
    const fields = normalizeKaneoTask(kaneoTask({ dueDate: "2026-12-31T00:00:00.000Z" }), { projectId: "p" }).fields;
    expect(await writeTrackerFields(w.ctx, "task_1", "kaneo", fields, 1_000, "read")).toBe("written");
    const writes = w.db._inserted.length + w.db._patched.length;
    for (const at of [2_000, 3_000, 4_000]) expect(await writeTrackerFields(w.ctx, "task_1", "kaneo", fields, at, "read")).toBe("same");
    expect(w.db._inserted.length + w.db._patched.length).toBe(writes);
    // a read begun before the row's last change, applied later, is still refused
    expect(await writeTrackerFields(w.ctx, "task_1", "kaneo", { due_date: null }, 500, "read")).toBe("older");
    expect(w.tables.task_tracker_fields[0].fields).toHaveLength(1);
  });
  test("a webhook that lacks a field keeps it, and one that carries it empty clears it", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue() });
    // a later webhook carrying only the cycle (as null) and no other field of the five
    await apply(w.ctx, { source_id: "src_1", issue: normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, updatedAt: "2026-09-03T00:00:00.000Z", cycle: null }) });
    expect(heldOf(w).map((f: any) => f[0])).toEqual(["estimate", "project", "project_milestone", "due_date"]);
    // and one that carries none leaves the rest
    await apply(w.ctx, { source_id: "src_1", issue: normalizeLinearIssue({ ...LINEAR_ISSUE_CREATE.data, updatedAt: "2026-09-04T00:00:00.000Z" }) });
    expect(heldOf(w).map((f: any) => f[0])).toEqual(["estimate", "project", "project_milestone", "due_date"]);
  });
  test("an older event after a newer one never overwrites it", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue({ estimate: 8 }, "2026-09-05T00:00:00.000Z") });
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue({ estimate: 2, dueDate: null }, "2026-09-02T00:00:00.000Z") });
    expect(heldOf(w).find((f: any) => f[0] === "estimate")?.[1]).toBe(8);
    expect(heldOf(w).some((f: any) => f[0] === "due_date")).toBe(true);
  });
  test("a stand-in for a comment or a deletion says nothing about the fields", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue() });
    await apply(w.ctx, { source_id: "src_1", issue: { ...linearIssue({ cycle: null }, "2026-09-09T00:00:00.000Z"), }, comment_only: true });
    await apply(w.ctx, { source_id: "src_1", issue: { ...linearIssue({ cycle: null }, "2026-09-09T00:00:00.000Z"), deleted: true } });
    expect(heldOf(w).map((f: any) => f[0])).toContain("cycle");
  });
  test("an issue with no field of its own and no row leaves no row", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: normalizeLinearIssue(LINEAR_ISSUE_CREATE.data) });
    expect(w.tables.task_tracker_fields).toHaveLength(0);
  });
  test("a value from a tracker is capped before it is stored", async () => {
    const w = world();
    await apply(w.ctx, { source_id: "src_1", issue: linearIssue({ projectMilestone: { id: "m", name: "x".repeat(10_000) } }) });
    expect(w.tables.task_tracker_fields[0].fields.find((f: any) => f.key === "project_milestone").text).toHaveLength(200);
  });
});

describe("who reads them", () => {
  const ctxFor = (viewer: string, owner: string, rows: any[] = [{ _id: "tf1", task_id: "task1", fields: [{ key: "cycle", type: "choice", text: "#12" }], remote_updated_at: 1 }]) => ({
    auth: { getUserIdentity: async () => ({ subject: `${viewer}|session` }) },
    db: makeFakeDb({
      users: [{ _id: "viewer" }, { _id: "other" }],
      tasks: [{ _id: "task1", short_id: "ct-1", user_id: owner, workspace: `user:${owner}` }],
      team_memberships: [],
      task_tracker_fields: rows,
    }),
  }) as any;
  test("the person who can open the task gets the fields", async () => {
    expect(await (webTrackerFields as any)._handler(ctxFor("viewer", "viewer"), { task_id: "task1" })).toEqual({ _id: "task1", fields: [{ key: "cycle", type: "choice", text: "#12" }] });
  });
  test("a person who cannot open the task gets nothing, not an empty row", async () => {
    expect(await (webTrackerFields as any)._handler(ctxFor("viewer", "other"), { task_id: "task1" })).toBeNull();
  });
  test("a task with no row has no fields", async () => {
    expect(await (webTrackerFields as any)._handler(ctxFor("viewer", "viewer", []), { task_id: "task1" })).toEqual({ _id: "task1", fields: [] });
  });
  test("nobody signed in gets nothing", async () => {
    const ctx = ctxFor("viewer", "viewer");
    ctx.auth.getUserIdentity = async () => null;
    expect(await (webTrackerFields as any)._handler(ctx, { task_id: "task1" })).toBeNull();
  });
});

describe("the first pull after the fields exist", () => {
  const source = (over: Record<string, any>) => ({ ...SOURCE, last_synced_at: 1_000_000, ...over });
  test("a pull that began at the start and ended stamps the version, a window does not", async () => {
    const w = engineCtx({ issue_sync_sources: [source({})] });
    await (markSourceSynced as any)._handler(w.ctx, { source_id: "src_1", fields_read: FIELDS_VERSION });
    expect(w.tables.issue_sync_sources[0].fields_read).toBe(FIELDS_VERSION);
    const w2 = engineCtx({ issue_sync_sources: [source({})] });
    await (markSourceSynced as any)._handler(w2.ctx, { source_id: "src_1" });
    expect(w2.tables.issue_sync_sources[0].fields_read).toBeUndefined();
  });
  test("a failed pull never stamps it", async () => {
    const w = engineCtx({ issue_sync_sources: [source({})] });
    await (markSourceSynced as any)._handler(w.ctx, { source_id: "src_1", fields_read: FIELDS_VERSION, error: "boom" });
    expect(w.tables.issue_sync_sources[0].fields_read).toBeUndefined();
  });
  test("the stamp only moves forward", async () => {
    const w = engineCtx({ issue_sync_sources: [source({ fields_read: FIELDS_VERSION + 3 })] });
    await (markSourceSynced as any)._handler(w.ctx, { source_id: "src_1", fields_read: FIELDS_VERSION });
    expect(w.tables.issue_sync_sources[0].fields_read).toBe(FIELDS_VERSION + 3);
  });
  test("a reconcile reads the window once the version is read, and from the start before", () => {
    expect(reconcileSince({ last_synced_at: 1_000_000 }, 300_000)).toBeUndefined();
    expect(reconcileSince({ last_synced_at: 1_000_000, fields_read: FIELDS_VERSION - 1 }, 300_000)).toBeUndefined();
    expect(reconcileSince({ last_synced_at: 1_000_000, fields_read: FIELDS_VERSION }, 300_000)).toBe(700_000);
    expect(reconcileSince({ fields_read: FIELDS_VERSION }, 300_000)).toBeUndefined();
  });
  test("every adapter describes its own fields and says whose clock it reads", () => {
    for (const id of ["linear", "github", "kaneo"] as const) {
      const adapter = adapterFor(id);
      expect(adapter.fields.length).toBeGreaterThan(0);
      expect(adapter.fields.every((f) => f.editable === false)).toBe(true);
    }
  });
});

describe("a held-back GitHub event", () => {
  const ghTask = () => ({
    ...structuredClone(TASK),
    external: { provider: "github", id: "I_1", identifier: "acme/w#5", url: "https://github.com/acme/w/issues/5", number: 5, repo: "acme/w", source_id: "src_1", remote_updated_at: Date.parse("2026-09-05T00:00:00Z"), synced_at: 1 },
  });
  const ghSource = { ...SOURCE, provider: "github", kind: "github_repo", external_id: "acme/w" };
  const ghIssue = (milestone: string, at: string) => normalizeGithubIssue({ id: 1, node_id: "I_1", number: 5, title: "Fix the sync", body: "It drops events under load.", state: "open", labels: [{ name: "bug" }], assignees: [], milestone: { title: milestone, html_url: "https://github.com/acme/w/milestone/1" }, updated_at: at }, "acme/w");
  test("an event older than the task's newest moves no field, the tracker's included", async () => {
    const w = engineCtx({ tasks: [ghTask()], issue_sync_sources: [ghSource], users: [ADA], task_history: [], task_comments: [], task_tracker_fields: [] });
    await apply(w.ctx, { source_id: "src_1", issue: ghIssue("v2", "2026-09-06T00:00:00Z") });
    await apply(w.ctx, { source_id: "src_1", issue: ghIssue("v1", "2026-09-04T00:00:00Z") });
    expect(w.tables.task_tracker_fields[0].fields[0].text).toBe("v2");
  });
  test("a GitHub opened event after the task exists leaves the fields to what the pull read", async () => {
    const w = engineCtx({ tasks: [ghTask()], issue_sync_sources: [ghSource], users: [ADA], task_history: [], task_comments: [], task_tracker_fields: [] });
    await apply(w.ctx, { source_id: "src_1", issue: ghIssue("v2", "2026-09-06T00:00:00Z") });
    await apply(w.ctx, { source_id: "src_1", issue: ghIssue("v9", "2026-09-07T00:00:00Z"), github_action: "opened" });
    expect(w.tables.task_tracker_fields[0].fields[0].text).toBe("v2");
  });
});

describe("a pull's end", () => {
  const run = async (since: number | undefined, next: any, hop: number) => {
    const calls: any[] = [];
    const ctx: any = { runMutation: async (_ref: any, args: any) => void calls.push(args), scheduler: { runAfter: async (_ms: number, _ref: any, args: any) => void calls.push({ scheduled: args }) } };
    await finishPull(ctx, "src_1" as any, since, next, hop, 3);
    return calls;
  };
  test("one that began at the start stamps the version, a window does not", async () => {
    expect(await run(undefined, undefined, 0)).toEqual([{ source_id: "src_1", round: 3, fields_read: FIELDS_VERSION }]);
    expect(await run(1_000, undefined, 0)).toEqual([{ source_id: "src_1", round: 3, fields_read: undefined }]);
  });
  test("one with pages left continues from the start and stamps nothing yet", async () => {
    const calls = await run(undefined, { page: 11 }, 0);
    expect(calls).toHaveLength(1);
    expect(calls[0].scheduled).toMatchObject({ since: undefined, page: 11, hop: 1 });
  });
});

describe("what a task's delete takes with it", () => {
  test("the support delete removes the row with the task", async () => {
    const w = engineCtx({ tasks: [{ _id: "task_1", short_id: "ct-1", title: "x", user_id: "u" }], task_comments: [], task_history: [], task_tracker_fields: [{ _id: "tf1", task_id: "task_1", fields: [], remote_updated_at: 1 }, { _id: "tf2", task_id: "task_2", fields: [], remote_updated_at: 1 }] });
    await (adminDeleteTask as any)._handler(w.ctx, { short_id: "ct-1" });
    expect(w.tables.task_tracker_fields.map((r: any) => r._id)).toEqual(["tf2"]);
  });
});

describe("what a Linear read asks for", () => {
  test("every field the description names is in the query", async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: any, init: any) => {
      seen.push(JSON.parse(init.body).query);
      return new Response(JSON.stringify({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }), { status: 200 });
    }) as any;
    try {
      await fetchIssuesPage("tok", { teamId: "t" });
    } finally {
      globalThis.fetch = realFetch;
    }
    for (const word of ["cycle {", "estimate", "project {", "projectMilestone {", "dueDate"]) expect(seen[0]).toContain(word);
  });
});
