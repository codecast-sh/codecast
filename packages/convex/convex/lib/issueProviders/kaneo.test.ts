import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { createHmac } from "node:crypto";
import { commentSlot, kaneoAdapter, readKaneoTask } from "./kaneo";
import { seenHash } from "./kaneoMapping";
import { KaneoApiError } from "./kaneoApi";
import { adapterFor } from "./index";
import { OutboundUrlError } from "../outboundUrlGuard";
import { BASE, COLUMNS, CONN, GATEWAY_ID, GATEWAY_SECRET, SECRETS, TOKEN, board, fakeKaneo, task } from "./kaneo.testkit";
import type { AdapterSource, NewTaskInfo, TaskPushInfo } from "./types";

// The Kaneo adapter against a stubbed Kaneo: every call it makes, in order.

const realFetch = globalThis.fetch;
const realError = console.error;
beforeEach(() => { delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });
afterEach(() => { globalThis.fetch = realFetch; console.error = realError; setSystemTime(); });

const leaks = (text: string) => SECRETS.filter((s) => text.toLowerCase().includes(s.toLowerCase()));
const SOURCE: AdapterSource = { provider: "kaneo", kind: "kaneo_project", external_id: "proj_k1", external_key: "ws_1", user_id: "u1" as any };
const MEMBERS = [{ id: "u_ada", name: "Ada", email: "Ada@Acme.dev" }, { id: "u_bo", name: "Bo", email: "bo@acme.dev" }];
const stub = (handler: Parameters<typeof fakeKaneo>[0]) => {
  const kaneo = fakeKaneo(handler);
  globalThis.fetch = kaneo.fetch;
  return kaneo;
};
const pullAll = async (source = SOURCE, opts: { resume?: any; maxPages?: number } = {}) => {
  const applied: Array<{ issue: any; comments: any[] }> = [];
  const result = await kaneoAdapter.pull(CONN, source, { resume: opts.resume ?? {}, maxPages: opts.maxPages ?? 10 }, async (issue, comments) => { applied.push({ issue, comments }); });
  return { applied, result };
};

describe("connect", () => {
  test("a connection's token and endpoint come from the stored credential, and none is null", async () => {
    const asked: any[] = [];
    const ctx = {
      runQuery: async (_fn: any, args: any) => { asked.push(args); return { connection_id: "conn_1" }; },
      runAction: async () => ({ ok: true, provider: "kaneo", token: TOKEN, config: {}, endpoint: CONN.endpoint }),
    };
    expect(await kaneoAdapter.connect(ctx, { teamId: "t1" as any, userId: "u1" as any })).toEqual({ token: TOKEN, endpoint: CONN.endpoint });
    expect(asked[0]).toMatchObject({ provider: "kaneo", team_id: "t1", user_id: "u1" });
    expect(await kaneoAdapter.connect({ runQuery: async () => null, runAction: async () => { throw new Error("unreached"); } }, { userId: "u1" as any })).toBeNull();
  });

  test("a credential that cannot be read is an error that names the reconnect and no secret", async () => {
    const ctx = {
      runQuery: async () => ({ connection_id: "conn_1" }),
      runAction: async () => ({ ok: false, error: "Kaneo endpoint undecryptable (CONNECTION_SECRETS_KEY rotated?): reconnect Kaneo" }),
    };
    await expect(kaneoAdapter.connect(ctx, { userId: "u1" as any })).rejects.toThrow("reconnect Kaneo");
  });
});

describe("pull (the reconcile and import fetch)", () => {
  test("lists the board, the planned and archived buckets, and hands each task over with its comments", async () => {
    const tasks = [
      task({ id: "t1", number: 1, status: "to-do", userId: "u_ada", assigneeName: "Ada" }),
      task({ id: "t2", number: 2, status: "in-progress", title: "Two" }),
      task({ id: "t3", number: 3, status: "done", title: "Three" }),
      task({ id: "t4", number: 4, status: "planned", title: "Later" }),
      task({ id: "t5", number: 5, status: "archived", title: "Gone" }),
    ];
    const kaneo = stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board(tasks) };
      if (call.path === "/api/workspace/ws_1/members") return { body: MEMBERS };
      if (call.path.startsWith("/api/comment/")) return { body: call.path.endsWith("/t1") ? [{ id: "c1", taskId: "t1", content: "Hello", createdAt: "2026-09-01T10:00:00.000Z", user: { name: "Bo" } }] : [] };
    });
    const { applied, result } = await pullAll();
    expect(result).toEqual({ seen: ["t1", "t2", "t3", "t4", "t5"] });
    expect(applied.map((a) => `${a.issue.identifier}:${a.issue.status}`)).toEqual(["KAN-1:open", "KAN-2:in_progress", "KAN-3:done", "KAN-4:backlog", "KAN-5:dropped"]);
    expect(applied[0].issue).toMatchObject({ assignee_id: "u_ada", assignee_email: "ada@acme.dev", assignee_label: "Ada", url: "" });
    expect(applied[0].comments.map((c) => `${c.id}:${c.body}:${c.author}`)).toEqual(["c1:Hello:Bo"]);
    expect(kaneo.calls.map((c) => c.path)).toEqual(["/api/task/tasks/proj_k1", "/api/workspace/ws_1/members", ...["t1", "t2", "t3", "t4", "t5"].map((id) => `/api/comment/${id}`)]);
  });

  test("a project of several pages is read page by page, and stops at the page cap with where to resume", async () => {
    const kaneo = stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") {
        const page = Number(call.query.get("page"));
        return { body: board([task({ id: `p${page}`, number: page })], {}, { page, totalPages: 3 }) };
      }
      return { body: [] };
    });
    const first = await pullAll(SOURCE, { maxPages: 2 });
    expect(first.applied.map((a) => a.issue.id)).toEqual(["p1", "p2"]);
    expect(first.result).toEqual({ next: { page: 3 } });
    const second = await pullAll(SOURCE, { resume: { page: 3 }, maxPages: 2 });
    expect(second.applied.map((a) => a.issue.id)).toEqual(["p3"]);
    expect(second.result).toEqual({});
    expect(kaneo.calls.filter((c) => c.path === "/api/task/tasks/proj_k1").map((c) => c.query.get("page"))).toEqual(["1", "2", "3"]);
  });

  test("the board's size is the count Kaneo gives, not a guess of a full page per page", async () => {
    // 10 tasks of a 20 task board: 20 is under the budget, so every task's comments are read. Guessed as 2 pages of 100 it would be 200.
    const tasks = Array.from({ length: 10 }, (_, i) => task({ id: `t${i}`, number: i }));
    const kaneo = stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board(call.query.get("page") === "2" ? [] : tasks, {}, { page: Number(call.query.get("page")), totalPages: 2, total: 20 }) };
      if (call.path === "/api/workspace/ws_1/members") return { body: [] };
      if (call.path.startsWith("/api/comment/")) return { body: [] };
    });
    await pullAll();
    expect(kaneo.calls.filter((c) => c.path.startsWith("/api/comment/"))).toHaveLength(10);
  });

  test("each pull reads the members again, whatever a delivery or a push held a moment ago", async () => {
    const kaneo = stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board([]) };
      if (call.path === "/api/workspace/ws_1/members") return { body: [] };
    });
    await pullAll();
    await pullAll();
    expect(kaneo.calls.filter((c) => c.path === "/api/workspace/ws_1/members")).toHaveLength(2);
  });

  test("comments are read for a bounded number of tasks, so a key's 100 requests a minute last", async () => {
    const many = Array.from({ length: 60 }, (_, i) => task({ id: `t${i}`, number: i + 1 }));
    const kaneo = stub((call) => (call.path === "/api/task/tasks/proj_k1" ? { body: board(many) } : { body: call.path.includes("/members") ? [] : [] }));
    const { applied } = await pullAll();
    expect(applied).toHaveLength(60);
    expect(kaneo.calls.filter((c) => c.path.startsWith("/api/comment/")).length).toBeLessThanOrEqual(40);
  });

  test("a board past the budget is read in turns of the source's own pull count, so every task's comments are reached within two turns", async () => {
    const many = Array.from({ length: 120 }, (_, i) => task({ id: `t${i}`, number: i + 1 }));
    const reached = new Set<string>();
    // 120 tasks are 6 windows: twelve pulls in a row, two turns whatever the clock says, read every task.
    for (let round = 0; round < 12; round++) {
      setSystemTime(new Date(Date.parse("2026-10-13T12:00:00Z") + (round % 2 === 0 ? 0 : 7 * 3_600_000) + round * 17_000));
      const kaneo = stub((call) => (call.path === "/api/task/tasks/proj_k1" ? { body: board(many) } : { body: [] }));
      await pullAll({ ...SOURCE, comment_round: 40 + round } as any);
      const reads = kaneo.calls.filter((c) => c.path.startsWith("/api/comment/"));
      expect(reads.length).toBeLessThanOrEqual(40);
      for (const c of reads) reached.add(c.path.split("/").pop()!);
    }
    expect(reached.size).toBe(120);
    // A board within the budget is read whole every time.
    expect(commentSlot("anything", 40, 0)).toBe(true);
    expect(commentSlot("anything", 40, 1)).toBe(true);
  });

  test("the window a pull reads follows the source's count and not the clock", async () => {
    const many = Array.from({ length: 120 }, (_, i) => task({ id: `t${i}`, number: i + 1 }));
    const readsAt = async (time: string) => {
      setSystemTime(new Date(time));
      const kaneo = stub((call) => (call.path === "/api/task/tasks/proj_k1" ? { body: board(many) } : { body: [] }));
      await pullAll({ ...SOURCE, comment_round: 3 } as any);
      return kaneo.calls.filter((c) => c.path.startsWith("/api/comment/")).map((c) => c.path).sort();
    };
    const first = await readsAt("2026-10-13T12:00:00Z");
    expect(first.length).toBeGreaterThan(0);
    expect(await readsAt("2026-10-13T12:14:59Z")).toEqual(first);
    expect(await readsAt("2026-10-14T03:00:00Z")).toEqual(first);
  });

  test("on a 1000 task board every task has its comments read within two turns of pulls, and no pull asks for more than it can afford", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => `task_${i}_${(i * 7919) % 1009}`);
    const WINDOWS = 50;
    // Whatever count a source is at, every task is first read within two turns of the windows, a turn's cuts being new for the next.
    for (const start of [0, 7, 49, 50, 333]) {
      const firstRead = new Map<string, number>();
      let busiest = 0;
      for (let round = start; round < start + 3 * WINDOWS; round++) {
        let reads = 0;
        for (const id of ids) {
          if (commentSlot(id, 1000, round)) {
            reads++;
            if (!firstRead.has(id)) firstRead.set(id, round);
          }
        }
        busiest = Math.max(busiest, reads);
      }
      expect(firstRead.size).toBe(1000);
      expect(Math.max(...firstRead.values()) - start).toBeLessThan(2 * WINDOWS);
      expect(busiest).toBeLessThanOrEqual(40);
    }
  });

  test("the tasks after the first 40 in board order are not the ones left out", async () => {
    const many = Array.from({ length: 90 }, (_, i) => task({ id: `t${i}`, number: i + 1 }));
    setSystemTime(new Date("2026-10-13T12:00:00Z"));
    const kaneo = stub((call) => (call.path === "/api/task/tasks/proj_k1" ? { body: board(many) } : { body: [] }));
    await pullAll();
    const ids = kaneo.calls.filter((c) => c.path.startsWith("/api/comment/")).map((c) => Number(c.path.split("/").pop()!.slice(1)));
    expect(Math.max(...ids)).toBeGreaterThan(40);
  });

  test("a rate limit on the board stops the pull after the pages already applied, and the error names the wait", async () => {
    const page = (n: number) => board([task({ id: `p${n}`, number: n })], {}, { page: n, totalPages: 3 });
    stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") {
        const n = Number(call.query.get("page"));
        return n === 2 ? { status: 429, body: { code: "RATE_LIMITED" }, headers: { "Retry-After": "42" } } : { body: page(n) };
      }
      return { body: [] };
    });
    const applied: string[] = [];
    const err: any = await kaneoAdapter.pull(CONN, SOURCE, { resume: {}, maxPages: 10 }, async (issue) => { applied.push(issue.id); }).catch((e) => e);
    expect(applied).toEqual(["p1"]);
    expect(err).toBeInstanceOf(KaneoApiError);
    expect(err.status).toBe(429);
    expect(err.message).toContain("retry in 42s");
    expect(leaks(err.message)).toEqual([]);
  });

  test("a rate limit on the member list is not the pull's failure: assignees stay unmatched", async () => {
    stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board([task({ userId: "u_ada" })]) };
      if (call.path.includes("/members")) return { status: 429, body: {}, headers: { "Retry-After": "5" } };
      return { body: [] };
    });
    const { applied } = await pullAll();
    expect(applied).toHaveLength(1);
    // Assigned, though nobody can be named: the id stands in, so the task never reads as unassigned.
    expect(applied[0].issue.assignee_label).toBe("u_ada");
  });

  test("a rate limit on comments stops reading them but every task is still applied", async () => {
    const kaneo = stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board([task({ id: "a" }), task({ id: "b", number: 8 }), task({ id: "c", number: 9 })]) };
      if (call.path.startsWith("/api/comment/")) return { status: 429, body: { code: "RATE_LIMITED" }, headers: { "Retry-After": "30" } };
      return { body: [] };
    });
    const { applied } = await pullAll();
    expect(applied.map((a) => a.issue.id)).toEqual(["a", "b", "c"]);
    expect(kaneo.calls.filter((c) => c.path.startsWith("/api/comment/"))).toHaveLength(1);
  });

  test("a member list the key may not read leaves assignees unmatched and syncs the rest", async () => {
    stub((call) => {
      if (call.path === "/api/task/tasks/proj_k1") return { body: board([task({ userId: "u_ada", assigneeName: "Ada" })]) };
      if (call.path.includes("/members")) return { status: 403, body: { message: "forbidden" } };
      return { body: [] };
    });
    const { applied } = await pullAll();
    expect(applied[0].issue).toMatchObject({ assignee_id: "u_ada", assignee_label: "Ada" });
    expect(applied[0].issue.assignee_email).toBeUndefined();
  });

  test("a failure reaches the engine as it is, with no key, address or header value in it", async () => {
    stub((call) => ({ status: 500, body: { message: `boom at ${BASE} with ${TOKEN} and ${GATEWAY_SECRET} (${call.path})` } }));
    const error = await pullAll().catch((e) => e);
    expect(error).toBeInstanceOf(KaneoApiError);
    expect(error.message).toContain("Kaneo answered 500");
    expect(leaks(error.message)).toEqual([]);
  });
});

describe("pushTask", () => {
  const info = (over: Partial<TaskPushInfo> = {}): TaskPushInfo => ({
    external: { provider: "kaneo", id: "task_1", identifier: "KAN-7", project_id: "proj_k1", team_id: "ws_1" },
    title: "New title",
    description: "New body",
    status: "in_review",
    priority: "urgent",
    labels: ["bug"],
    assignee_cleared: false,
    assignee_emails: ["ADA@acme.dev", "other@acme.dev"],
    ...over,
  });
  const server = () => stub((call) => {
    if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: MEMBERS };
    if (call.method === "PATCH") return { body: task() };
  });
  const patches = (kaneo: ReturnType<typeof fakeKaneo>) => kaneo.calls.filter((c) => c.method === "PATCH");

  test("the fields named go in one PATCH, the status as the column's slug and the assignee as the member with that email", async () => {
    const kaneo = server();
    const out = await kaneoAdapter.pushTask({}, CONN, info(), new Set(["title", "description", "priority", "status", "assignee", "labels"]));
    expect(out).toEqual({
      pushed: true,
      seen: { title: seenHash("New title"), description: seenHash("New body"), priority: "urgent", status: "in-review", assignee: "u_ada" },
    });
    expect(patches(kaneo)).toHaveLength(1);
    expect(patches(kaneo)[0].path).toBe("/api/task/task_1");
    // Labels are not a Kaneo field here: they are never in the body.
    expect(patches(kaneo)[0].body).toEqual({ title: "New title", description: "New body", priority: "urgent", status: "in-review", userId: "u_ada" });
  });

  test("only the fields named are sent, and none is no request", async () => {
    const kaneo = server();
    expect(await kaneoAdapter.pushTask({}, CONN, info(), new Set(["title"]))).toEqual({ pushed: true, seen: { title: seenHash("New title") } });
    expect(patches(kaneo)[0].body).toEqual({ title: "New title" });
    expect(kaneo.calls.some((c) => c.path.includes("/column/"))).toBe(false);
    const before = kaneo.calls.length;
    expect(await kaneoAdapter.pushTask({}, CONN, info(), new Set(["labels"]))).toEqual({ skipped: "nothing_to_push" });
    expect(kaneo.calls).toHaveLength(before);
  });

  test("cleared here is unassigned there, and a priority of none is Kaneo's no-priority", async () => {
    const kaneo = server();
    await kaneoAdapter.pushTask({}, CONN, info({ assignee_cleared: true, priority: "none" }), new Set(["assignee", "priority"]));
    expect(patches(kaneo)[0].body).toEqual({ priority: "no-priority", userId: null });
  });

  test("a person with no Kaneo member is left as Kaneo has them, and a category with no column leaves the status alone", async () => {
    const kaneo = server();
    await kaneoAdapter.pushTask({}, CONN, info({ assignee_emails: ["nobody@acme.dev"], status: "dropped" }), new Set(["assignee", "status", "title"]));
    expect(patches(kaneo)[0].body).toEqual({ title: "New title" });
  });

  test("an issue with no project cannot be addressed", async () => {
    const kaneo = server();
    const out = await kaneoAdapter.pushTask({}, CONN, info({ external: { provider: "kaneo", id: "task_1", identifier: "KAN-7" } }), new Set(["title"]));
    expect(out).toEqual({ skipped: "no_project" });
    expect(kaneo.calls).toEqual([]);
  });

  test("a refusal from Kaneo carries no secret", async () => {
    stub(() => ({ status: 403, body: { message: `no access for ${TOKEN} via ${GATEWAY_ID}` } }));
    const error = await kaneoAdapter.pushTask({}, CONN, info(), new Set(["title"])).catch((e) => e);
    expect(error.message).toMatch(/\b403\b/);
    expect(leaks(error.message)).toEqual([]);
  });
});

describe("createIssue and pushComment", () => {
  const newTask: NewTaskInfo = { title: "Born here", description: "Body", status: "in_progress", priority: "medium", labels: [], assignee_emails: ["bo@acme.dev"] };

  test("a task born on our side is created in the project's matching column, with its priority and assignee", async () => {
    const kaneo = stub((call) => {
      if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
      if (call.path === "/api/workspace/ws_1/members") return { body: MEMBERS };
      if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", name: "Kanban", workspaceId: "ws_1" } };
      if (call.method === "POST" && call.path === "/api/task/proj_k1") return { body: task({ id: "task_new", number: 11, title: call.body.title, status: call.body.status, priority: call.body.priority, userId: call.body.userId }) };
    });
    const out = await kaneoAdapter.createIssue({}, CONN, SOURCE, newTask);
    expect(kaneo.calls.find((c) => c.method === "POST")!.body).toEqual({ title: "Born here", description: "Body", priority: "medium", status: "in-progress", userId: "u_bo" });
    if (!("issue" in out)) throw new Error("no issue");
    expect(out.issue).toMatchObject({ provider: "kaneo", id: "task_new", identifier: "KAN-11", status: "in_progress", project_id: "proj_k1", team_id: "ws_1" });
  });

  test("a project that cannot be read leaves nothing created, so the next reconcile imports no duplicate", async () => {
    const kaneo = stub((call) => {
      if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
      if (call.path === "/api/workspace/ws_1/members") return { body: MEMBERS };
      if (call.path === "/api/project/proj_k1") return { status: 503, body: { message: "unavailable" } };
      if (call.method === "POST") return { body: task({ id: "task_new" }) };
    });
    await expect(kaneoAdapter.createIssue({}, CONN, SOURCE, newTask)).rejects.toThrow("503");
    expect(kaneo.calls.some((c) => c.method === "POST")).toBe(false);
  });

  test("a project with no columns has nowhere to put it", async () => {
    stub((call) => (call.path === "/api/column/proj_k1" ? { body: [] } : { body: [] }));
    expect(await kaneoAdapter.createIssue({}, CONN, SOURCE, newTask)).toEqual({ skipped: "no_columns" });
  });

  test("a comment is posted on the task and its id comes back, which is what stops the echo", async () => {
    const kaneo = stub((call) => (call.method === "POST" ? { body: { id: "c_9", content: call.body.content } } : undefined));
    expect(await kaneoAdapter.pushComment(CONN, { provider: "kaneo", id: "task_1", identifier: "KAN-7" }, "Looks good")).toEqual({ id: "c_9" });
    expect(kaneo.calls[0]).toMatchObject({ method: "POST", path: "/api/comment/task_1", body: { content: "Looks good" } });
    expect(await kaneoAdapter.pushComment(CONN, { provider: "kaneo", id: "", identifier: "" }, "x")).toBeNull();
  });
});

describe("verifyWebhook", () => {
  const SECRET = ["whsec", "kaneo", "7788"].join("-");
  const body = JSON.stringify({ event: "task.created", timestamp: "2026-09-01T10:00:00.000Z", project: { id: "proj_k1" }, task: { id: "task_1" } });
  const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");
  const req = (over: { rawBody?: string; sig?: string | null; secret?: string | undefined } = {}) => ({
    rawBody: over.rawBody ?? body,
    header: (name: string) => (name.toLowerCase() === "x-kaneo-signature" ? (over.sig === undefined ? sign(over.rawBody ?? body) : over.sig) : null),
    secret: "secret" in over ? over.secret : SECRET,
  });

  test("the HMAC-SHA256 hex of the exact body under the secret is accepted, and its payload handed on", async () => {
    const verdict = await kaneoAdapter.verifyWebhook(req());
    expect(verdict).toEqual({ ok: true, payload: JSON.parse(body) });
  });

  test("a wrong signature, a body changed after signing, another secret and no signature are all 401", async () => {
    for (const r of [req({ sig: "0".repeat(64) }), req({ sig: sign(body + " ") }), req({ sig: sign(body, "another-secret") }), req({ sig: null }), req({ sig: "" })]) {
      const verdict = await kaneoAdapter.verifyWebhook(r);
      expect(verdict).toEqual({ ok: false, status: 401, error: "Invalid signature" });
    }
    expect(await kaneoAdapter.verifyWebhook(req({ rawBody: body.replace("task_1", "task_2"), sig: sign(body) }))).toMatchObject({ ok: false, status: 401 });
  });

  test("no secret on the deployment is our misconfiguration: 500, so Kaneo retries once it is set", async () => {
    expect(await kaneoAdapter.verifyWebhook(req({ secret: undefined }))).toEqual({ ok: false, status: 500, error: "Webhook not configured" });
    expect(await kaneoAdapter.verifyWebhook(req({ secret: "" }))).toMatchObject({ status: 500 });
  });

  test("a signed body that is not JSON is 400", async () => {
    const raw = "not json";
    expect(await kaneoAdapter.verifyWebhook(req({ rawBody: raw, sig: sign(raw) }))).toEqual({ ok: false, status: 400, error: "Invalid JSON" });
  });
});

describe("listCandidates", () => {
  const ctx = { runQuery: async () => ({ connection_id: "c1" }), runAction: async () => ({ ok: true, provider: "kaneo", token: TOKEN, config: {}, endpoint: CONN.endpoint }) };

  test("every workspace's live projects, the workspace id riding along for a push", async () => {
    stub((call) => {
      if (call.path === "/api/workspace") return { body: [{ id: "ws_1", name: "Acme" }, { id: "ws_2", name: "Side" }] };
      if (call.path === "/api/project") return { body: call.query.get("workspaceId") === "ws_1" ? [{ id: "p1", name: "Web", slug: "WEB", workspaceId: "ws_1" }, { id: "p2", name: "Old", slug: "OLD", workspaceId: "ws_1", archivedAt: "2026-01-01T00:00:00.000Z" }] : [{ id: "p3", name: "Infra", slug: "INF", workspaceId: "ws_2" }] };
    });
    expect(await kaneoAdapter.listCandidates(ctx, { userId: "u1" as any })).toEqual([
      { kind: "kaneo_project", external_id: "p1", external_key: "ws_1", name: "Acme / Web" },
      { kind: "kaneo_project", external_id: "p3", external_key: "ws_2", name: "Side / Infra" },
    ]);
  });

  test("a workspace or project name that holds a secret is stored without it, and cut like a connection's label", async () => {
    stub((call) => {
      if (call.path === "/api/workspace") return { body: [{ id: "ws_1", name: `${"w".repeat(30)}${TOKEN}` }] };
      if (call.path === "/api/project") return { body: [{ id: "p1", name: `${"p".repeat(30)}${GATEWAY_SECRET} ${"q".repeat(60)}`, slug: "WEB", workspaceId: "ws_1" }] };
    });
    const [candidate] = await kaneoAdapter.listCandidates(ctx, { userId: "u1" as any });
    expect(candidate.name.length).toBeLessThanOrEqual(80);
    expect(leaks(candidate.name)).toEqual([]);
    expect(candidate.name).toContain("[redacted]");
  });

  test("no connection lists nothing, and a failure carries no secret", async () => {
    expect(await kaneoAdapter.listCandidates({ ...ctx, runQuery: async () => null }, { userId: "u1" as any })).toEqual([]);
    stub(() => ({ status: 500, body: { message: `${TOKEN} ${GATEWAY_SECRET} ${BASE}` } }));
    const error = await kaneoAdapter.listCandidates(ctx, { userId: "u1" as any }).catch((e) => e);
    expect(error.message).toContain("500");
    expect(leaks(error.message)).toEqual([]);
  });
});

describe("diff against what Kaneo held when we last looked", () => {
  const issue = (over: Record<string, any> = {}, seen: Record<string, string> = {}): any => ({
    provider: "kaneo", id: "t", identifier: "KAN-1", url: "", title: "Same", description: "body", status: "open", priority: "high", labels: [], remote_updated_at: 9_000_000,
    seen: { title: seenHash("Same"), description: seenHash("body"), status: "to-do", priority: "high", assignee: "", ...seen }, ...over,
  });
  const mine = (over: Record<string, any> = {}, seen: Record<string, string> | null = { title: seenHash("Same"), description: seenHash("body"), status: "to-do", priority: "high", assignee: "" }): any => ({
    title: "Local edit", description: "body", status: "open", priority: "high", labels: [], external: seen ? { seen } : {}, ...over,
  });

  test("a local edit that Kaneo has not changed is left alone, whatever the read time", () => {
    expect(kaneoAdapter.diff(mine(), issue(), {})).toEqual({});
  });

  test("a field Kaneo moved applies, and one it did not move stays ours", () => {
    const moved = issue({ title: "Renamed there", priority: "low" }, { title: seenHash("Renamed there"), priority: "low" });
    expect(kaneoAdapter.diff(mine({ priority: "urgent" }), moved, {})).toEqual({ title: "Renamed there", priority: "low" });
    // Priority was not moved: ours (urgent) stays against Kaneo's unchanged high.
    const titleOnly = issue({ title: "Renamed there" }, { title: seenHash("Renamed there") });
    expect(kaneoAdapter.diff(mine({ priority: "urgent" }), titleOnly, {})).toEqual({ title: "Renamed there" });
  });

  test("a task with no record yet applies whatever differs, as it did before", () => {
    expect(kaneoAdapter.diff(mine({}, null as any), issue(), {})).toEqual({ title: "Same" });
  });

  test("the unassign rule needs Kaneo to have moved the assignee", () => {
    const task = mine({ assignee: "u_local", external: { assignee_label: "Ada", seen: { assignee: "u_ada" } } });
    const stillAssigned = issue({ assignee_label: "Ada" }, { assignee: "u_ada" });
    expect(kaneoAdapter.diff(task, stillAssigned, {}).assignee).toBeUndefined();
    const cleared = issue({}, { assignee: "" });
    expect(kaneoAdapter.diff(task, cleared, {}).assignee).toBeNull();
  });
});

describe("diff", () => {
  test("labels are not Kaneo's to say: an empty list never clears ours, and the other fields still diff", () => {
    const issue: any = { provider: "kaneo", id: "t", identifier: "KAN-1", url: "", title: "Renamed", description: "same", status: "done", priority: "low", labels: [], remote_updated_at: 5_000 };
    const mine: any = { title: "Old", description: "same", status: "open", priority: "high", labels: ["bug", "p1"] };
    expect(kaneoAdapter.diff(mine, issue, {})).toEqual({ title: "Renamed", status: "done", priority: "low" });
  });
});

test("readKaneoTask reads the task, its project, columns, members and comments fresh", async () => {
  const kaneo = stub((call) => {
    if (call.path === "/api/task/task_1") return { body: task({ userId: "u_bo", status: "done" }) };
    if (call.path === "/api/project/proj_k1") return { body: { id: "proj_k1", slug: "KAN", name: "Kanban", workspaceId: "ws_1" } };
    if (call.path === "/api/column/proj_k1") return { body: COLUMNS };
    if (call.path === "/api/workspace/ws_1/members") return { body: MEMBERS };
    if (call.path === "/api/comment/task_1") return { body: [{ id: "c1", taskId: "task_1", content: "Done!", createdAt: "2026-09-01T10:00:00.000Z", user: { name: "Bo" } }] };
  });
  const { issue, comments } = await readKaneoTask(CONN, "task_1", "proj_k1", { now: 9 });
  expect(issue).toMatchObject({ identifier: "KAN-7", status: "done", assignee_email: "bo@acme.dev", remote_updated_at: 9 });
  expect(comments.map((c) => c.body)).toEqual(["Done!"]);
  kaneo.calls.length = 0;
  expect((await readKaneoTask(CONN, "task_1", "proj_k1", { comments: false })).comments).toEqual([]);
  expect(kaneo.calls.some((c) => c.path.startsWith("/api/comment/"))).toBe(false);
});

describe("which failed pushes are tried again", () => {
  const failure = (status: number, retryAfterMs?: number) => new KaneoApiError(`Kaneo answered ${status}`, status, retryAfterMs);
  const wait = (error: unknown, retries = 0) => kaneoAdapter.pushRetry!(error, retries);

  test("a rate limit waits what Kaneo asked, within a second and two minutes", () => {
    expect(wait(failure(429, 30_000))).toBe(30_000);
    expect(wait(failure(429, 9_999_000))).toBe(120_000);
    expect(wait(failure(429, 0))).toBe(1_000);
  });

  test("a rate limit or a server error with no ask waits 15 seconds, then twice as long, and gives up after three retries", () => {
    for (const status of [429, 500, 502, 503, 504]) {
      expect([0, 1, 2].map((retries) => wait(failure(status), retries))).toEqual([15_000, 30_000, 60_000]);
      expect(wait(failure(status), 3)).toBeNull();
    }
  });

  test("a refusal that would come back the same is never tried again", () => {
    for (const status of [400, 401, 403, 404, 409, 422, 0]) expect(wait(failure(status))).toBeNull();
    expect(wait(failure(200))).toBeNull();
  });

  test("a timeout and a dropped connection are tried again, a refused address and any other error are not", () => {
    expect(wait(new OutboundUrlError("could not reach [endpoint]"))).toBe(15_000);
    expect(wait(new OutboundUrlError("could not reach kaneo.example.com"), 2)).toBe(60_000);
    expect(wait(new OutboundUrlError("not reachable from codecast's servers: it is a private address"))).toBeNull();
    expect(wait(new OutboundUrlError("kaneo.example.com answered with a redirect (302), which is not followed"))).toBeNull();
    expect(wait(new TypeError("fetch failed"))).toBeNull();
    expect(wait(new Error("boom"))).toBeNull();
    expect(wait("boom")).toBeNull();
    expect(wait(undefined)).toBeNull();
  });

  test("Linear and GitHub keep their pushes as they were, never retried", () => {
    expect(adapterFor("linear").pushRetry).toBeUndefined();
    expect(adapterFor("github").pushRetry).toBeUndefined();
  });
});
