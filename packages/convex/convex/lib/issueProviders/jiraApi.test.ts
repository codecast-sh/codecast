import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as api from "./jiraApi";
import { BASE, BASIC, CONN, EMAIL, GATEWAY_ID, GATEWAY_SECRET, HEADERS, SECRETS, TOKEN, fakeJira, issue } from "./jira.testkit";

// Every Jira call is made through endpointRequest with the token and the pair as it is sent named as secrets:
// the guard runs on each request and nothing it throws carries the token, the address or a header value.

beforeEach(() => { delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });

const leaks = (text: string) => SECRETS.filter((s) => text.toLowerCase().includes(s.toLowerCase()));
const noSleep = async () => {};

describe("the requests", () => {
  test("each call goes to /rest/api/3 under the base URL, with the email and token as Basic and the connection's headers", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    const io = { fetch: jira.fetch };
    await api.validateJira(CONN, io);
    await api.searchIssues(CONN, "project = 10000", ["summary"], "tok", io);
    await api.getIssue(CONN, "10001", ["summary", "status"], io);
    await api.listComments(CONN, "10001", 100, io);
    await api.createComment(CONN, "10001", { type: "doc" }, io);
    await api.updateIssue(CONN, "10001", { summary: "T" }, io);
    await api.assignIssue(CONN, "10001", null, io);
    await api.listTransitions(CONN, "10001", io);
    await api.doTransition(CONN, "10001", "31", io);
    await api.searchAssignable(CONN, "10001", "ada@acme.dev", io);
    await api.getProject(CONN, "10000", io);
    await api.listProjects(CONN, 50, io);
    await api.createIssue(CONN, { summary: "S" }, io);
    expect(jira.calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`)).toEqual([
      "GET /rest/api/3/myself",
      "POST /rest/api/3/search/jql",
      "GET /rest/api/3/issue/10001?fields=summary%2Cstatus",
      "GET /rest/api/3/issue/10001/comment?startAt=100&maxResults=100&orderBy=created",
      "POST /rest/api/3/issue/10001/comment",
      "PUT /rest/api/3/issue/10001",
      "PUT /rest/api/3/issue/10001/assignee",
      "GET /rest/api/3/issue/10001/transitions?expand=transitions.fields",
      "POST /rest/api/3/issue/10001/transitions",
      "GET /rest/api/3/user/assignable/search?issueKey=10001&query=ada%40acme.dev&maxResults=10",
      "GET /rest/api/3/project/10000",
      "GET /rest/api/3/project/search?startAt=50&maxResults=50&orderBy=name",
      "POST /rest/api/3/issue",
    ]);
    for (const call of jira.calls) {
      expect(call.headers.get("authorization")).toBe(BASIC);
      expect(call.headers.get("cf-access-client-id")).toBe(GATEWAY_ID);
      expect(call.headers.get("cf-access-client-secret")).toBe(GATEWAY_SECRET);
    }
    expect(jira.calls[1].body).toEqual({ jql: "project = 10000", fields: ["summary"], maxResults: 50, nextPageToken: "tok" });
    expect(jira.calls[4].body).toEqual({ body: { type: "doc" }, properties: [{ key: "sd.public.comment", value: { internal: true } }] });
    expect(jira.calls[5].body).toEqual({ fields: { summary: "T" } });
    expect(jira.calls[6].body).toEqual({ accountId: null });
    expect(jira.calls[8].body).toEqual({ transition: { id: "31" } });
    expect(atob(BASIC.slice(6))).toBe(`${EMAIL}:${TOKEN}`);
  });

  test("an id cannot steer the path: it is one segment, and . and .. are refused", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    await api.getIssue(CONN, "../admin/users", ["summary"], { fetch: jira.fetch }).catch(() => {});
    expect(jira.calls[0]?.path).toBe("/rest/api/3/issue/..%2Fadmin%2Fusers");
    for (const id of [".", "..", ""]) await expect(api.getIssue(CONN, id, ["summary"], { fetch: jira.fetch })).rejects.toThrow("cannot be put in a path");
    expect(jira.calls).toHaveLength(1);
  });

  test("an answer that never ends is cut off at the cap, and a page that is not JSON is not Jira's API", async () => {
    const declared = fakeJira(() => ({ text: "{}", headers: { "content-length": String(17 * 1024 * 1024) } }));
    await expect(api.getIssue(CONN, "10001", ["summary"], { fetch: declared.fetch })).rejects.toThrow("not Jira's API");
    const page = fakeJira(() => ({ text: "<html>Log in to Atlassian</html>", headers: { "Content-Type": "text/html" } }));
    await expect(api.getIssue(CONN, "10001", ["summary"], { fetch: page.fetch })).rejects.toThrow("did not answer like Jira's API");
  });

  test("a connection with no base URL makes no call at all", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    await expect(api.getIssue({ token: TOKEN, user: EMAIL }, "10001", ["summary"], { fetch: jira.fetch })).rejects.toThrow("no base URL");
    expect(jira.calls).toEqual([]);
  });

  test("a base URL with a path keeps it", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    await api.getProject({ ...CONN, endpoint: { base_url: `${BASE}/jira`, headers: HEADERS } }, "10000", { fetch: jira.fetch });
    expect(jira.calls[0].path).toBe("/jira/rest/api/3/project/10000");
  });

  test("a non-ASCII email still makes a header", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    await api.getProject({ ...CONN, user: "zoë@acme.dev" }, "10000", { fetch: jira.fetch });
    expect(jira.calls[0].headers.get("authorization")).toMatch(/^Basic [A-Za-z0-9+/=]+$/);
  });
});

describe("what an error says", () => {
  test("a server that echoes the request back leaves no token, pair, address or header value in the message", async () => {
    const echo = `bad request for ${BASE}/rest/api/3/issue with ${BASIC} ${TOKEN}, ${GATEWAY_ID} ${GATEWAY_SECRET} at acme.atlassian.net`;
    const jira = fakeJira(() => ({ status: 400, body: { errorMessages: [echo], errors: { summary: echo } } }));
    const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch }).catch((e) => e);
    expect(error).toBeInstanceOf(api.JiraApiError);
    expect(error.status).toBe(400);
    expect(error.message).toContain("Jira answered 400");
    expect(leaks(error.message)).toEqual([]);
  });

  // The error is cut to a few hundred characters. A secret the cut splits is no longer a whole value for
  // the scrub, so the scrub runs on the whole body first and the cut comes after.
  const pieces = (text: string, secret: string) => {
    const out: string[] = [];
    for (let i = 0; i + 6 <= secret.length; i++) out.push(secret.slice(i, i + 6));
    return out.filter((piece) => text.includes(piece));
  };
  const shapes: Array<[string, (text: string) => { text?: string; body?: unknown }]> = [
    ["a plain body", (text) => ({ text })],
    ["an error message", (text) => ({ body: { errorMessages: [text] } })],
    ["a field error", (text) => ({ body: { errors: { description: text } } })],
  ];
  for (const [name, shape] of shapes) {
    test(`${name} that holds a token or a gateway header where the cut falls leaves no part of it`, async () => {
      for (const secret of [TOKEN, GATEWAY_ID, GATEWAY_SECRET, btoa(`${EMAIL}:${TOKEN}`)]) {
        for (const at of [150, 190, 194, 197, 199, 200, 201]) {
          const jira = fakeJira(() => ({ status: 400, ...shape(`${"x".repeat(at)}${secret}${"y".repeat(40)}`) }));
          const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch }).catch((e) => e);
          expect(error.message).toContain("Jira answered 400");
          expect(pieces(error.message, secret)).toEqual([]);
        }
      }
    });
  }

  test("an auth refusal names its status, so the engine parks the source, and says nothing of the token", async () => {
    const jira = fakeJira(() => ({ status: 401, text: `Basic Authentication Failure for ${TOKEN}` }));
    const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch }).catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
    expect(leaks(error.message)).toEqual([]);
  });
});

describe("rate limits", () => {
  test("a short one is waited out once and the call goes through", async () => {
    let n = 0;
    const waits: number[] = [];
    const jira = fakeJira(() => (++n === 1 ? { status: 429, body: {}, headers: { "Retry-After": "2" } } : { body: issue() }));
    const res = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch, sleep: async (ms) => { waits.push(ms); } });
    expect(res.key).toBe("ENG-7");
    expect(waits).toEqual([2000]);
    expect(jira.calls).toHaveLength(2);
  });

  test("a long one is thrown with the wait named and its length kept, and nothing is retried inside the call", async () => {
    const jira = fakeJira(() => ({ status: 429, body: {}, headers: { "Retry-After": "42" } }));
    const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch, sleep: noSleep }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.message).toContain("retry in 42s");
    expect(error.retryAfterMs).toBe(42_000);
    expect(jira.calls).toHaveLength(1);
  });

  test("a second limit after the wait is thrown, not waited out again", async () => {
    const jira = fakeJira(() => ({ status: 429, body: {}, headers: { "Retry-After": "1" } }));
    const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch, sleep: noSleep }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(jira.calls).toHaveLength(2);
  });

  test("a 503 on a write is not repeated, since it may have landed", async () => {
    const jira = fakeJira(() => ({ status: 503, body: {}, headers: { "Retry-After": "1" } }));
    const error = await api.updateIssue(CONN, "10001", { summary: "x" }, { fetch: jira.fetch, sleep: noSleep }).catch((e) => e);
    expect(error.status).toBe(503);
    expect(jira.calls).toHaveLength(1);
  });

  test("a retry-after header is cut short and scrubbed like the rest", async () => {
    const jira = fakeJira(() => ({ status: 429, body: {}, headers: { "retry-after": `${"9".repeat(300)}${TOKEN}` } }));
    const error = await api.getIssue(CONN, "10001", ["summary"], { fetch: jira.fetch, sleep: noSleep }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.message.length).toBeLessThan(200);
    expect(pieces(error.message, TOKEN)).toEqual([]);
  });

  function pieces(text: string, secret: string) {
    const out: string[] = [];
    for (let i = 0; i + 6 <= secret.length; i++) out.push(secret.slice(i, i + 6));
    return out.filter((piece) => text.includes(piece));
  }
});

describe("the guard runs on every request", () => {
  test("with no allowlist, a base URL inside our network, or not https, is refused before anything is sent, and the message holds no secret", async () => {
    for (const base_url of ["https://127.0.0.1", "https://10.0.0.5/jira", "https://169.254.169.254", "https://localhost", "http://acme.atlassian.net"]) {
      const jira = fakeJira(() => ({ body: {} }));
      const error = await api.getProject({ ...CONN, endpoint: { base_url, headers: HEADERS } }, "10000", { fetch: jira.fetch }).catch((e) => e);
      expect(error, base_url).toBeInstanceOf(Error);
      expect(jira.calls, base_url).toEqual([]);
      expect(leaks(error.message), base_url).toEqual([]);
      expect(error.message).not.toContain("10.0.0.5");
    }
  });

  test("a public name that resolves to a private address is refused at the request, not only when saved", async () => {
    const jira = fakeJira(() => ({ body: {} }));
    const error = await api.getProject(CONN, "10000", { fetch: jira.fetch, resolve: async () => ["10.0.0.5"] }).catch((e) => e);
    expect(error.message).toContain("not reachable from codecast's servers");
    expect(jira.calls).toEqual([]);
    expect(leaks(error.message)).toEqual([]);
  });

  test("a redirect is an error and is not followed, whoever it points at", async () => {
    const jira = fakeJira(() => ({ status: 302, text: "", headers: { Location: "https://elsewhere.example.org/steal" } }));
    const error = await api.getProject(CONN, "10000", { fetch: jira.fetch }).catch((e) => e);
    expect(error.message).toContain("redirect");
    expect(jira.calls).toHaveLength(1);
    expect(leaks(error.message)).toEqual([]);
  });

  test("the operator's allowlist lets a listed private Jira through, and only that", async () => {
    const realWarn = console.warn;
    console.warn = () => {};
    process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS = "10.50.0.0/16";
    try {
      const jira = fakeJira(() => ({ body: { id: "10000" } }));
      const listed = { ...CONN, endpoint: { base_url: "https://10.50.1.2", headers: HEADERS } };
      expect((await api.getProject(listed, "10000", { fetch: jira.fetch })).id).toBe("10000");
      const other = { ...CONN, endpoint: { base_url: "https://10.51.1.2", headers: HEADERS } };
      await expect(api.getProject(other, "10000", { fetch: jira.fetch })).rejects.toThrow("not reachable");
    } finally {
      console.warn = realWarn;
    }
  });
});

describe("validateJira", () => {
  test("who the token is, is the proof, and the name is the label", async () => {
    const jira = fakeJira(() => ({ body: { accountId: "acc1", displayName: "Ana", emailAddress: EMAIL } }));
    expect(await api.validateJira(CONN, { fetch: jira.fetch })).toEqual({ ok: true, label: "Ana", account_id: "acc1" });
  });

  test("a refused token, a page that is not Jira, and a failure each say so without a secret", async () => {
    const run = async (answer: any) => await api.validateJira(CONN, { fetch: fakeJira(() => answer).fetch });
    expect(await run({ status: 401, text: `no ${TOKEN}` })).toEqual({ ok: false, error: "Jira refused the email and token (401)" });
    expect(await run({ status: 403, body: {} })).toEqual({ ok: false, error: "Jira refused the email and token (403)" });
    const notJira = await run({ body: { hello: "world" } });
    expect(notJira.ok).toBe(false);
    const broken = await run({ status: 500, body: { errorMessages: [`boom ${GATEWAY_SECRET}`] } });
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(leaks(broken.error)).toEqual([]);
  });

  test("a label is capped, since every teammate reads it on the card", async () => {
    const jira = fakeJira(() => ({ body: { accountId: "acc1", displayName: "A".repeat(500) } }));
    const res = await api.validateJira(CONN, { fetch: jira.fetch });
    expect(res.ok && res.label.length).toBeLessThanOrEqual(80);
  });
});

test("the client has no way to the network but endpointRequest, and names both forms of the credential as secrets", () => {
  const source = readFileSync(join(import.meta.dir, "jiraApi.ts"), "utf8");
  expect(source.match(/\bfetch\(/g) ?? []).toEqual([]);
  expect(source.match(/endpointRequest\(/g)).toHaveLength(1);
  expect(source).toMatch(/secrets:\s*secretsOf\(conn\)/);
  expect(source).toMatch(/const secretsOf = \(conn: ProviderConn\) => \[conn\.token, basic\(conn\)\.slice\(6\), basic\(conn\)\]/);
});
