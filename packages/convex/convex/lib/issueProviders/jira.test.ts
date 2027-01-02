// The Jira adapter against a faked Jira: what a push writes and in what order, how a status moves, what
// a pull asks for, how a webhook is judged, and what an echo of our own write does (issue-sync.md S15).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { OutboundUrlError } from "../outboundUrlGuard";
import { jiraAdapter } from "./jira";
import { JiraApiError } from "./jiraApi";
import { canonicalDescription, labelsSeen, normalizeJiraIssue, textHash } from "./jiraMapping";
import { CONN, adf, alive, fakeJira, issue, sid, transition, type JiraCall } from "./jira.testkit";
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
const route = (call: JiraCall, state: Record<string, any> = {}) => {
  if (call.method === "GET" && call.path === "/rest/api/3/issue/10001") return { body: issue({}, state.fields ?? {}) };
  if (call.method === "GET" && call.path === "/rest/api/3/issue/10001/transitions") return { body: { transitions: state.transitions ?? [] } };
  if (call.method === "GET" && call.path === "/rest/api/3/user/assignable/search") return { body: state.users ?? [] };
  if (call.method === "GET" && call.path === "/rest/api/3/project/10000") return { body: { id: "10000", issueTypes: [{ id: "5", name: "Sub-task", subtask: true }, { id: "3", name: "Task", subtask: false }, { id: "1", name: "Bug", subtask: false }] } };
  if (call.method === "POST" && call.path === "/rest/api/3/issue") return { status: 201, body: { id: "10001", key: "ENG-7" } };
  if (call.method === "POST" && call.path === "/rest/api/3/issue/10001/comment") return { status: 201, body: { id: "9001" } };
  if (["PUT", "POST"].includes(call.method)) return { status: 204 };
  return undefined;
};
function play(state: Record<string, any> = {}) {
  const jira = fakeJira((call) => route(call, state));
  globalThis.fetch = jira.fetch;
  return jira;
}
const writes = (jira: { calls: JiraCall[] }) => jira.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace("/rest/api/3", "")}`);

describe("pushTask", () => {
  test("title, description and labels go in one write, the description as ADF and the labels in Jira's spelling", async () => {
    const jira = play();
    const out = await jiraAdapter.pushTask({}, CONN, info({ title: "Fix\nthe sync", description: "Some **bold** words", labels: ["needs review", "bug"] }), new Set(["title", "description", "labels"]));
    // A push says what Jira holds of each field it wrote (docs S15), so the read that follows is no edit.
    expect(out).toEqual({ pushed: true, seen: { title: textHash("Fix the sync"), description: textHash(canonicalDescription("Some **bold** words")), labels: labelsSeen(["bug", "needs-review"]) }, replaced: { title: textHash("Fix the sync"), description: textHash("It drops events."), labels: labelsSeen([]) } });
    expect(writes(jira)).toEqual(["PUT /issue/10001"]);
    const body = jira.calls.find((c) => c.method === "PUT")!.body;
    const fields = body.fields;
    expect(fields.summary).toBe("Fix the sync");
    // Labels go as the ones added and removed, never the whole set.
    expect(fields.labels).toBeUndefined();
    expect(body.update).toEqual({ labels: [{ add: "needs-review" }, { add: "bug" }] });
    expect(fields.description).toMatchObject({ version: 1, type: "doc" });
    expect(JSON.stringify(fields.description)).toContain('"strong"');
  });

  test("a push that fails after a write says what landed, with what Jira held of it before", async () => {
    play({ transitions: [transition("31", "Start", "In Progress", "indeterminate")] });
    const real = globalThis.fetch;
    globalThis.fetch = ((i: any, init: any) => (init?.method === "POST" && String(i).endsWith("/transitions") ? Promise.resolve(new Response("{}", { status: 429, headers: { "retry-after": "60" } })) : real(i, init))) as any;
    const error: any = await jiraAdapter.pushTask({}, CONN, info({ title: "Fix the sync", description: "Other words", status: "in_progress", status_name: "In Progress" }), new Set(["description", "status"])).catch((e) => e);
    expect(error).toBeInstanceOf(JiraApiError);
    expect(error.landed).toEqual({ fields: ["description"], seen: { description: textHash(canonicalDescription("Other words")) }, replaced: { description: textHash("It drops events.") } });
  });

  test("a push that fails before any write carries nothing", async () => {
    play();
    const real = globalThis.fetch;
    globalThis.fetch = ((i: any, init: any) => (init?.method === "PUT" ? Promise.resolve(new Response("{}", { status: 429 })) : real(i, init))) as any;
    const error: any = await jiraAdapter.pushTask({}, CONN, info({ title: "Another" }), new Set(["title"])).catch((e) => e);
    expect(error.landed).toBeUndefined();
  });

  test("a cleared description is null, so Jira clears it too", async () => {
    const jira = play();
    await jiraAdapter.pushTask({}, CONN, info({ description: "  " }), new Set(["description"]));
    expect(jira.calls.find((c) => c.method === "PUT")!.body.fields).toEqual({ description: null });
  });

  test("a field that was not asked for is not sent, and a push with nothing to send sends nothing", async () => {
    const jira = play();
    expect(await jiraAdapter.pushTask({}, CONN, info(), new Set(["priority"]))).toEqual({ skipped: "nothing_to_push" });
    expect(await jiraAdapter.pushTask({}, CONN, info({ external: { provider: "jira", id: "", identifier: "" } }), new Set(["title"]))).toEqual({ skipped: "no_issue" });
    expect(jira.calls).toEqual([]);
  });

  test("a status moves by the transition that leads to it, and only that one is run", async () => {
    const jira = play({ transitions: [transition("11", "Start", "In Progress", "indeterminate"), transition("31", "Finish", "Done", "done")] });
    expect(await jiraAdapter.pushTask({}, CONN, info({ status: "done" }), new Set(["status"]))).toEqual({ pushed: true, seen: { status: "s-31" }, replaced: { status: "1" } });
    expect(writes(jira)).toEqual(["POST /issue/10001/transitions"]);
    expect(jira.calls.find((c) => c.method === "POST")!.body).toEqual({ transition: { id: "31" } });
  });

  test("an issue already in the wanted category is left as it is, and the push says which status Jira holds", async () => {
    const jira = play({ transitions: [transition("31", "Finish", "Done", "done")] });
    expect(await jiraAdapter.pushTask({}, CONN, info({ status: "open" }), new Set(["status"]))).toEqual({ pushed: true, seen: { status: "1" } });
    expect(writes(jira)).toEqual([]);
  });

  test("when the workflow offers no way there, nothing is forced and the task is told why, while the other fields still land", async () => {
    const jira = play({ transitions: [transition("11", "Start", "In Progress", "indeterminate")] });
    const out = await jiraAdapter.pushTask({}, CONN, info({ status: "done", title: "New title" }), new Set(["title", "status"]));
    const refused = (out as any).refused;
    expect((out as any).pushed).toBe(true);
    expect(refused.labels).toEqual([]);
    expect(refused.note).toContain('No transition from "To Do" leads to a Done status');
    expect(refused.note).toContain("ENG-7");
    expect(writes(jira)).toEqual(["PUT /issue/10001"]);
  });

  test("a transition whose screen asks for a field is not run, and the note names the field", async () => {
    const needs = transition("31", "Finish", "Done", "done", { hasScreen: true, fields: { resolution: { required: true, hasDefaultValue: false, name: "Resolution" } } });
    const jira = play({ transitions: [needs] });
    const out = await jiraAdapter.pushTask({}, CONN, info({ status: "done" }), new Set(["status"]));
    expect((out as any).refused.note).toContain("Resolution");
    expect(writes(jira)).toEqual([]);
  });

  test("an assignee is found by the email Jira shows, and an email it hides is not guessed at", async () => {
    const found = play({ users: [{ accountId: "a-other", emailAddress: "someone@else.dev" }, { accountId: "acc1", emailAddress: "Ada@Acme.dev", accountType: "atlassian" }] });
    await jiraAdapter.pushTask({}, CONN, info({ assignee_emails: ["ada@acme.dev"] }), new Set(["assignee"]));
    expect(found.calls.find((c) => c.path.endsWith("/assignee"))!.body).toEqual({ accountId: "acc1" });
    const hidden = play({ users: [{ accountId: "acc1", displayName: "Ada" }] });
    expect(await jiraAdapter.pushTask({}, CONN, info({ assignee_emails: ["ada@acme.dev"] }), new Set(["assignee"]))).toEqual({ skipped: "nothing_to_push" });
    expect(writes(hidden)).toEqual([]);
  });

  test("an unassign clears the assignee", async () => {
    const jira = play();
    await jiraAdapter.pushTask({}, CONN, info({ assignee_cleared: true }), new Set(["assignee"]));
    expect(jira.calls.find((c) => c.path.endsWith("/assignee"))!.body).toEqual({ accountId: null });
  });

  test("an issue that was deleted answers 404 and the failure is thrown for the task to show", async () => {
    globalThis.fetch = fakeJira(() => undefined).fetch;
    const error = await jiraAdapter.pushTask({}, CONN, info(), new Set(["title"])).catch((e) => e);
    expect(error).toBeInstanceOf(JiraApiError);
    expect(error.status).toBe(404);
  });

  test("a token that stops working is a 401 thrown with no secret in it", async () => {
    globalThis.fetch = fakeJira(() => ({ status: 401, text: `bad ${CONN.token}` })).fetch;
    const error = await jiraAdapter.pushTask({}, CONN, info(), new Set(["title"])).catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
    expect(error.message).not.toContain(CONN.token);
  });
});

describe("a failed push is tried again only when waiting can help", () => {
  const api = (status: number, retryAfterMs?: number) => new JiraApiError("x", status, retryAfterMs);
  test("429, 5xx and an unreachable host, never a 400, 401, 403 or 404 or a refused address", () => {
    expect(jiraAdapter.pushRetry!(api(429, 30_000), 0)).toBe(30_000);
    expect(jiraAdapter.pushRetry!(api(503), 0)).toBe(15_000);
    expect(jiraAdapter.pushRetry!(api(502), 1)).toBe(30_000);
    expect(jiraAdapter.pushRetry!(new OutboundUrlError("could not reach the host"), 0)).toBe(15_000);
    for (const status of [400, 401, 403, 404]) expect(jiraAdapter.pushRetry!(api(status), 0)).toBeNull();
    expect(jiraAdapter.pushRetry!(new OutboundUrlError("not reachable from codecast's servers"), 0)).toBeNull();
    expect(jiraAdapter.pushRetry!(new Error("boom"), 0)).toBeNull();
    expect(jiraAdapter.pushRetry!(api(429), 3)).toBeNull();
  });
});

describe("createIssue", () => {
  const source = { provider: "jira" as const, kind: "jira_project", external_id: sid("10000"), external_key: "ENG", user_id: "u" as any };
  const fresh = (over: Partial<NewTaskInfo> = {}): NewTaskInfo => ({ title: "New thing", description: "Body", status: "open", labels: ["x y"], assignee_emails: [], ...over });

  test("an issue is made in the project as its plain Task type, never a sub-task, and read back as the link", async () => {
    const jira = play();
    const out = await jiraAdapter.createIssue({}, CONN, source, fresh());
    expect(out).toMatchObject({ issue: { provider: "jira", id: sid("10001"), identifier: "ENG-7" } });
    const body = jira.calls.find((c) => c.method === "POST" && c.path === "/rest/api/3/issue")!.body;
    expect(body.fields).toMatchObject({ project: { id: "10000" }, issuetype: { id: "3" }, summary: "New thing", labels: ["x-y"] });
    expect(body.fields.description.type).toBe("doc");
  });

  test("a status the workflow cannot reach from the start is left, and the issue is still linked", async () => {
    const jira = play({ transitions: [] });
    const out = await jiraAdapter.createIssue({}, CONN, source, fresh({ status: "done" }));
    expect(out).toMatchObject({ issue: { id: sid("10001") } });
    expect(writes(jira)).toEqual(["POST /issue"]);
  });

  test("a project with no issue type to create is skipped, not guessed", async () => {
    globalThis.fetch = fakeJira((call) => (call.path === "/rest/api/3/project/10000" ? { body: { id: "10000", issueTypes: [{ id: "5", name: "Sub-task", subtask: true }] } } : undefined)).fetch;
    expect(await jiraAdapter.createIssue({}, CONN, source, fresh())).toEqual({ skipped: "no_issue_type" });
  });
});

describe("pushComment", () => {
  test("a comment is posted as ADF and its id and page come back", async () => {
    const jira = play();
    const out = await jiraAdapter.pushComment(CONN, { provider: "jira", id: sid("10001"), identifier: "ENG-7" }, "Looks **good**");
    expect(out).toEqual({ id: sid("9001"), url: "https://acme.atlassian.net/browse/ENG-7?focusedCommentId=9001" });
    expect(jira.calls.find((c) => c.method === "POST")!.body.body).toMatchObject({ type: "doc" });
  });

  test("an empty comment, or an issue with no id, posts nothing", async () => {
    const jira = play();
    expect(await jiraAdapter.pushComment(CONN, { provider: "jira", id: sid("10001"), identifier: "ENG-7" }, "  ")).toBeNull();
    expect(await jiraAdapter.pushComment(CONN, { provider: "jira", id: "", identifier: "" }, "hi")).toBeNull();
    expect(jira.calls).toEqual([]);
  });
});

describe("pull", () => {
  const source = { provider: "jira" as const, kind: "jira_project", external_id: sid("10000"), user_id: "u" as any };
  const collect = async (resume: any = {}, since?: number, maxPages = 5) => {
    const got: Array<{ id: string; comments: string[] }> = [];
    const res = await jiraAdapter.pull(CONN, source, { since, resume, maxPages }, async (i, c) => { got.push({ id: i.id, comments: c.map((x) => x.body) }); });
    return { got, res };
  };
  const searches = (jira: { calls: JiraCall[] }) => jira.calls.filter((c) => c.path === "/rest/api/3/search/jql");

  test("a first pull asks for the whole project, oldest change first, and applies each issue with its comments", async () => {
    const a = issue({ id: "1", key: "ENG-1" }, { comment: { comments: [{ id: "c1", body: adf("hello"), created: "2026-12-01T10:00:00.000+0000" }], total: 1, startAt: 0, maxResults: 100 } });
    const jira = fakeJira(alive(() => ({ body: { issues: [a, issue({ id: "2", key: "ENG-2" })], isLast: true } })));
    globalThis.fetch = jira.fetch;
    const { got, res } = await collect();
    expect(got).toEqual([{ id: sid("1"), comments: ["hello"] }, { id: sid("2"), comments: [] }]);
    expect(res).toEqual({});
    // Who the token is comes first, then the search, by the bare id Jira knows.
    expect(jira.calls[0].path).toBe("/rest/api/3/myself");
    const [search] = searches(jira);
    expect(search.body.jql).toBe("project = 10000 ORDER BY updated ASC, key ASC");
    expect(search.body.fields).toContain("comment");
    expect(search.body.fields).not.toContain("parent");
  });

  test("a reconcile asks for what changed in minutes back from now, which no time zone moves, with a minute to spare", async () => {
    const jira = fakeJira(alive(() => ({ body: { issues: [], isLast: true } })));
    globalThis.fetch = jira.fetch;
    await collect({}, Date.now() - 20 * 60_000 - 1000);
    expect(searches(jira)[0].body.jql).toBe('project = 10000 AND updated >= "-22m" ORDER BY updated ASC, key ASC');
    await collect({}, Date.now() + 5_000);
    expect(searches(jira)[1].body.jql).toContain('updated >= "-2m"');
  });

  test("pages follow the token, and a pull that stops at its page cap says where to go on", async () => {
    let n = 0;
    const jira = fakeJira(alive(() => {
      n++;
      return { body: { issues: [issue({ id: String(n), key: `ENG-${n}` })], isLast: false, nextPageToken: `t${n}` } };
    }));
    globalThis.fetch = jira.fetch;
    const { got, res } = await collect({}, undefined, 2);
    expect(got.map((g) => g.id)).toEqual([sid("1"), sid("2")]);
    expect(res).toEqual({ next: { after: "t2" } });
    expect(searches(jira).map((c) => c.body.nextPageToken)).toEqual([undefined, "t1"]);
    const resumed = await collect({ after: "t2" }, undefined, 1);
    expect(searches(jira)[2].body.nextPageToken).toBe("t2");
    expect(resumed.res).toEqual({ next: { after: "t3" } });
  });

  test("a run that continues keeps the minutes it began with, so a page token is read against the query that made it", async () => {
    const jira = fakeJira(alive(() => ({ body: { issues: [issue()], isLast: false, nextPageToken: "t1" } })));
    globalThis.fetch = jira.fetch;
    const first = await collect({}, Date.now() - 20 * 60_000 - 1000, 1);
    expect(first.res).toEqual({ next: { after: "22:t1" } });
    // Long after, and with a later `since`: the window of the first page is the one asked again.
    const next = await collect(first.res.next, Date.now() - 1000, 1);
    const asked = searches(jira);
    expect(asked[1].body.jql).toContain('updated >= "-22m"');
    expect(asked[1].body.nextPageToken).toBe("t1");
    expect(next.res).toEqual({ next: { after: "22:t1" } });
  });

  test("a comment list cut short is read again from the start, because the embedded page is not a prefix to trust", async () => {
    const embedded = { comments: [{ id: "c1", body: adf("one"), created: "2026-12-01T10:00:00.000+0000" }], total: 3, startAt: 0, maxResults: 1 };
    const jira = fakeJira(alive((call) => {
      if (call.path === "/rest/api/3/search/jql") return { body: { issues: [issue({}, { comment: embedded })], isLast: true } };
      if (call.path === "/rest/api/3/issue/10001/comment") return { body: { comments: [{ id: "c1", body: adf("one") }, { id: "c2", body: adf("two") }, { id: "c3", body: adf("three") }], total: 3, startAt: 0 } };
      return undefined;
    }));
    globalThis.fetch = jira.fetch;
    const { got } = await collect();
    expect(got[0].comments).toEqual(["one", "two", "three"]);
    expect(jira.calls.find((c) => c.path.endsWith("/comment"))!.query.get("startAt")).toBe("0");
  });

  test("a rate limit that does not clear ends the pull with the page to go on from and the wait Jira asks for, after what was read has been applied", async () => {
    let n = 0;
    globalThis.fetch = fakeJira(alive(() => (++n === 1 ? { body: { issues: [issue()], isLast: false, nextPageToken: "t1" } } : { status: 429, body: {}, headers: { "Retry-After": "90" } }))).fetch;
    const got: string[] = [];
    const out: any = await jiraAdapter.pull(CONN, source, { resume: {}, maxPages: 5 }, async (i) => { got.push(i.id); });
    expect(got).toEqual([sid("10001")]);
    expect(out.next).toEqual({ after: "t1" });
    expect(out.wait).toBe(90_000);
  });

  test("a token that stops working fails the pull with the status in the message, which parks the source", async () => {
    globalThis.fetch = fakeJira(() => ({ status: 401, text: "no" })).fetch;
    const error = await collect().catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
  });

  test("a source with no numeric project id is refused rather than searched by a guess", async () => {
    const jira = play();
    await expect(jiraAdapter.pull(CONN, { ...source, external_id: sid("ENG OR 1=1") }, { resume: {}, maxPages: 1 }, async () => {})).rejects.toThrow();
    expect(jira.calls.filter((c) => c.path.includes("search"))).toEqual([]);
  });
});

describe("listCandidates", () => {
  test("the projects a connection can see, each with its key, a page at a time", async () => {
    const calls: number[] = [];
    globalThis.fetch = fakeJira((call) => {
      calls.push(Number(call.query.get("startAt")));
      return call.query.get("startAt") === "0"
        ? { body: { values: [{ id: "10000", key: "ENG", name: "Engineering" }, { id: "10001", key: "OLD", name: "Old", archived: true }], isLast: false } }
        : { body: { values: [{ id: "10002", key: "OPS", name: "Operations" }], isLast: true } };
    }).fetch;
    const ctx = {
      runQuery: async () => ({ connection_id: "c1" }),
      runAction: async () => ({ ok: true, token: CONN.token, config: { email: CONN.user }, endpoint: CONN.endpoint }),
    };
    expect(await jiraAdapter.listCandidates(ctx, { userId: "u" as any })).toEqual([
      { kind: "jira_project", external_id: sid("10000"), external_key: "ENG", name: "ENG · Engineering" },
      { kind: "jira_project", external_id: sid("10002"), external_key: "OPS", name: "OPS · Operations" },
    ]);
    expect(calls).toEqual([0, 2]);
  });
});

describe("verifyWebhook", () => {
  const SECRET = ["whk", "secret", "0042"].join("-");
  const body = JSON.stringify({ webhookEvent: "jira:issue_updated", issue: { id: "10001" } });
  const sign = (text: string, secret = SECRET, method = "sha256") => `${method}=${createHmac("sha256", secret).update(text).digest("hex")}`;
  const verify = (headers: Record<string, string>, over: Record<string, any> = {}) =>
    jiraAdapter.verifyWebhook({ rawBody: body, header: (n) => headers[n.toLowerCase()] ?? null, secret: SECRET, ...over });

  test("a body signed with the secret passes, and its parsed payload is handed on", async () => {
    expect(await verify({ "x-hub-signature": sign(body) })).toEqual({ ok: true, payload: JSON.parse(body) });
  });

  test("an unsigned delivery is refused, as is a wrong secret, a changed body, another method and a signature with no method", async () => {
    const refused = { ok: false, status: 401, error: "Invalid signature" };
    expect(await verify({})).toEqual(refused);
    expect(await verify({ "x-hub-signature": "" })).toEqual(refused);
    expect(await verify({ "x-hub-signature": sign(body, "another-secret") })).toEqual(refused);
    expect(await verify({ "x-hub-signature": sign(`${body} `) })).toEqual(refused);
    expect(await verify({ "x-hub-signature": sign(body, SECRET, "sha1") })).toEqual(refused);
    expect(await verify({ "x-hub-signature": sign(body).slice(7) })).toEqual(refused);
    expect(await verify({ "x-hub-signature": `sha256=${"0".repeat(64)}` })).toEqual(refused);
    expect(await verify({ "x-hub-signature": "sha256=" })).toEqual(refused);
  });

  test("a deployment with no secret for the source answers 500 so Jira retries, never a pass", async () => {
    expect(await verify({ "x-hub-signature": sign(body) }, { secret: undefined })).toEqual({ ok: false, status: 500, error: "Webhook not configured" });
    expect(await verify({ "x-hub-signature": sign(body) }, { secret: "" })).toEqual({ ok: false, status: 500, error: "Webhook not configured" });
  });

  test("a signed body that is not JSON is a bad request", async () => {
    const text = "not json";
    expect(await verify({ "x-hub-signature": sign(text) }, { rawBody: text })).toEqual({ ok: false, status: 400, error: "Invalid JSON" });
  });

  test("the signature is compared in constant time", () => {
    const source = require("node:fs").readFileSync(require("node:path").join(import.meta.dir, "../hmac.ts"), "utf8");
    expect(source).toContain("timingSafeEqual(signature, prefix + (await hmacSha256Hex(secret, message)))");
  });
});

describe("diff: an echo of our own write changes nothing", () => {
  const task = (over: Record<string, any> = {}) => ({ title: "Fix\nthe sync", description: "* one\n* two", status: "open", labels: ["needs review"], external: { field_ts: { title: 1, description: 1, labels: 1 } }, ...over });
  const read = (over: Record<string, any> = {}, fields: Record<string, any> = {}) =>
    normalizeJiraIssue(issue({}, { summary: "Fix the sync", description: adf("x"), labels: ["needs-review"], updated: "2026-12-02T00:00:00.000+0000", ...fields }), { now: 1, ...over });

  test("the title on one line, the labels without spaces and the Markdown as Jira rewrites it are what we wrote", () => {
    const echoed = read({}, { description: { version: 1, type: "doc", content: [{ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }, { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "two" }] }] }] }] } });
    expect(jiraAdapter.diff(task(), echoed)).toEqual({});
  });

  test("an edit made in Jira still applies", () => {
    const edited = read({}, { summary: "Another title", labels: ["bug"], description: adf("rewritten") });
    expect(jiraAdapter.diff(task(), edited)).toEqual({ title: "Another title", description: "rewritten", labels: ["bug"] });
  });

  test("a read older than our last push of a field does not overwrite it, and priority is never touched", () => {
    const old = read({}, { summary: "Old title", updated: "2026-11-01T00:00:00.000+0000" });
    const t = task({ title: "Mine", external: { field_ts: { title: Date.parse("2026-12-01T00:00:00Z") } } });
    expect(jiraAdapter.diff(t, old).title).toBeUndefined();
    expect(jiraAdapter.diff(task({ priority: "high" }), read()).priority).toBeUndefined();
  });

  test("a status Jira moved applies, through the category", () => {
    const moved = read({}, { status: { name: "Done", statusCategory: { key: "done" } } });
    expect(jiraAdapter.diff(task(), moved).status).toBe("done");
  });
});
