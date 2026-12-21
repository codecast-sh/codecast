import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as api from "./kaneoApi";
import { BASE, CONN, GATEWAY_ID, GATEWAY_SECRET, HEADERS, SECRETS, TOKEN, board, fakeKaneo } from "./kaneo.testkit";

// Every Kaneo call is made through endpointRequest with the token named as a
// secret: the guard runs on each request and nothing it throws carries the key,
// the address or a header value.

beforeEach(() => { delete process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS; });

const leaks = (text: string) => SECRETS.filter((s) => text.toLowerCase().includes(s.toLowerCase()));

describe("the requests", () => {
  test("each call goes to /api under the base URL, with the bearer key and the connection's headers", async () => {
    const kaneo = fakeKaneo((call) => ({ body: call.path.endsWith("/tasks/proj_k1") ? board([]) : call.method === "GET" && call.path === "/api/workspace" ? [] : {} }));
    const io = { fetch: kaneo.fetch };
    await api.listWorkspaces(CONN, io);
    await api.listProjects(CONN, "ws 1", io);
    await api.getProject(CONN, "proj_k1", io);
    await api.listColumns(CONN, "proj_k1", io);
    await api.listMembers(CONN, "ws_1", io);
    await api.listBoardPage(CONN, "proj_k1", 3, io);
    await api.getTask(CONN, "task_1", io);
    await api.patchTask(CONN, "task_1", { title: "T", userId: null }, io);
    await api.createTask(CONN, "proj_k1", { title: "T", description: "D", priority: "low", status: "to-do" }, io);
    await api.listComments(CONN, "task_1", io);
    await api.createComment(CONN, "task_1", "hello", io);
    expect(kaneo.calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ""}`)).toEqual([
      "GET /api/workspace",
      "GET /api/project?workspaceId=ws+1",
      "GET /api/project/proj_k1",
      "GET /api/column/proj_k1",
      "GET /api/workspace/ws_1/members",
      "GET /api/task/tasks/proj_k1?page=3&limit=100",
      "GET /api/task/task_1",
      "PATCH /api/task/task_1",
      "POST /api/task/proj_k1",
      "GET /api/comment/task_1",
      "POST /api/comment/task_1",
    ]);
    for (const call of kaneo.calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("cf-access-client-id")).toBe(GATEWAY_ID);
      expect(call.headers.get("cf-access-client-secret")).toBe(GATEWAY_SECRET);
    }
    expect(kaneo.calls[7].body).toEqual({ title: "T", userId: null });
    expect(kaneo.calls[10].body).toEqual({ content: "hello" });
  });

  test("an id cannot steer the path: it is encoded as one segment", async () => {
    const kaneo = fakeKaneo(() => ({ body: {} }));
    await api.getTask(CONN, "../admin/users", { fetch: kaneo.fetch }).catch(() => {});
    expect(kaneo.calls[0]?.path).toBe("/api/task/..%2Fadmin%2Fusers");
  });

  test("an id of . or .. is no path segment: encodeURIComponent leaves them, a server would step up the path", async () => {
    const kaneo = fakeKaneo(() => ({ body: {} }));
    for (const id of [".", "..", ""]) {
      await expect(api.getTask(CONN, id, { fetch: kaneo.fetch })).rejects.toThrow("cannot be put in a path");
      await expect(api.listColumns(CONN, id, { fetch: kaneo.fetch })).rejects.toThrow("cannot be put in a path");
    }
    expect(kaneo.calls).toEqual([]);
  });

  test("an answer that never ends is cut off at the cap, declared or streamed, and says so", async () => {
    const declared = fakeKaneo(() => ({ text: "{}", headers: { "content-length": String(api.MAX_RESPONSE_BYTES + 1) } }));
    await expect(api.getTask(CONN, "task_1", { fetch: declared.fetch })).rejects.toThrow("not Kaneo's API");
    const chunk = new Uint8Array(1024 * 1024).fill(97);
    let sent = 0;
    const streamed = fakeKaneo(() => ({ text: "x" }));
    const base = streamed.fetch;
    const endless = (async (input: any, init: any) => {
      const url = new URL(String(input));
      if (url.hostname.includes("dns")) return await base(input, init);
      const body = new ReadableStream({ pull(controller) { sent++; controller.enqueue(chunk); } });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    await expect(api.getTask(CONN, "task_1", { fetch: endless })).rejects.toThrow("not Kaneo's API");
    expect(sent).toBeLessThanOrEqual(api.MAX_RESPONSE_BYTES / chunk.length + 3);
  });

  test("a connection with no base URL makes no call at all", async () => {
    const kaneo = fakeKaneo(() => ({ body: [] }));
    await expect(api.listWorkspaces({ token: TOKEN }, { fetch: kaneo.fetch })).rejects.toThrow("no base URL");
    expect(kaneo.calls).toEqual([]);
  });

  test("the pull path of a base URL with a prefix keeps it", async () => {
    const kaneo = fakeKaneo(() => ({ body: [] }));
    await api.listWorkspaces({ token: TOKEN, endpoint: { base_url: `${BASE}/kaneo`, headers: HEADERS } }, { fetch: kaneo.fetch });
    expect(kaneo.calls[0].path).toBe("/kaneo/api/workspace");
  });
});

describe("what an error says", () => {
  test("a server that echoes the request back leaves no key, address or header value in the message", async () => {
    const echo = `bad request for ${BASE}/api/task with Bearer ${TOKEN}, ${GATEWAY_ID} ${GATEWAY_SECRET} at kaneo.example.com`;
    const kaneo = fakeKaneo(() => ({ status: 400, body: { message: echo } }));
    const error = await api.getTask(CONN, "task_1", { fetch: kaneo.fetch }).catch((e) => e);
    expect(error).toBeInstanceOf(api.KaneoApiError);
    expect(error.status).toBe(400);
    expect(error.message).toContain("Kaneo answered 400");
    expect(leaks(error.message)).toEqual([]);
  });

  // The error is cut to a few hundred characters. A secret the cut splits is no longer a whole value
  // for the scrub, so the scrub runs on the whole body first and the cut comes after.
  const pieces = (text: string, secret: string) => {
    const out: string[] = [];
    for (let i = 0; i + 6 <= secret.length; i++) out.push(secret.slice(i, i + 6));
    return out.filter((piece) => text.includes(piece));
  };
  const SPLIT_AT = [150, 190, 194, 197, 199, 200, 201];
  const bodies: Array<[string, (text: string) => { text?: string; body?: unknown }]> = [
    ["a plain body", (text) => ({ text })],
    ["a JSON message", (text) => ({ body: { message: text } })],
    ["a JSON error", (text) => ({ body: { error: text } })],
  ];

  for (const [name, shape] of bodies) {
    test(`${name} that holds a key or a gateway header where the cut falls leaves no part of it`, async () => {
      for (const secret of [TOKEN, GATEWAY_ID, GATEWAY_SECRET]) {
        for (const at of SPLIT_AT) {
          const kaneo = fakeKaneo(() => ({ status: 400, ...shape(`${"x".repeat(at)}${secret}${"y".repeat(40)}`) }));
          const error = await api.getTask(CONN, "task_1", { fetch: kaneo.fetch }).catch((e) => e);
          expect(error.message).toContain("Kaneo answered 400");
          expect(pieces(error.message, secret)).toEqual([]);
        }
      }
    });
  }

  // A server may echo a value as JSON writes it (an escaped slash), or as a URL holds it. The scrub knows each form.
  describe("a value echoed in another form", () => {
    const SLASHED = ["gw", "secret", "ab/cd", "56+78"].join("/");
    const KEY_SLASHED = ["key", "with/slash", "0042"].join("-");
    const conn = { token: KEY_SLASHED, endpoint: { base_url: BASE, headers: { "X-Gw": SLASHED } } };
    const forms = (value: string) => [value.replace(/\//g, "\\/"), encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1)];
    const answers: Array<[string, (form: string) => { status: number; text?: string; body?: unknown }]> = [
      ["a JSON body with no message, error or code", (form) => ({ status: 400, text: `{"echo":{"x-gw":"${form}"}}` })],
      ["a plain body", (form) => ({ status: 502, text: `bad gateway for x-gw=${form}` })],
      ["a JSON message", (form) => ({ status: 400, body: { message: `refused ${form}` } })],
    ];
    for (const [name, answer] of answers) {
      test(`${name} shows neither the header value nor the key in any form`, async () => {
        for (const value of [SLASHED, KEY_SLASHED]) {
          for (const form of forms(value)) {
            const kaneo = fakeKaneo(() => answer(form));
            const error = await api.getTask(conn, "task_1", { fetch: kaneo.fetch }).catch((e) => e);
            expect(error.message).toContain("Kaneo answered");
            expect(error.message.includes(form)).toBe(false);
            expect(error.message.includes(value)).toBe(false);
          }
        }
      });
    }
  });

  test("a retry-after header is cut short and scrubbed like the rest", async () => {
    const kaneo = fakeKaneo(() => ({ status: 429, body: {}, headers: { "retry-after": `${"9".repeat(300)}${TOKEN}` } }));
    const error = await api.getTask(CONN, "task_1", { fetch: kaneo.fetch }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.message.length).toBeLessThan(200);
    expect(pieces(error.message, TOKEN)).toEqual([]);
  });

  test("an auth refusal names its status, so the engine parks the source", async () => {
    const kaneo = fakeKaneo(() => ({ status: 401, body: { code: "UNAUTHORIZED" } }));
    const error = await api.listWorkspaces(CONN, { fetch: kaneo.fetch }).catch((e) => e);
    expect(error.message).toMatch(/\b401\b/);
    expect(error.message).toContain("UNAUTHORIZED");
  });

  test("a rate limit says how long to wait", async () => {
    const kaneo = fakeKaneo(() => ({ status: 429, body: { code: "RATE_LIMITED" }, headers: { "Retry-After": "42" } }));
    const error = await api.listComments(CONN, "task_1", { fetch: kaneo.fetch }).catch((e) => e);
    expect(error.status).toBe(429);
    expect(error.message).toContain("retry in 42s");
  });

  test("a page that is not JSON is not Kaneo's API", async () => {
    const kaneo = fakeKaneo(() => ({ text: "<html>Sign in to continue</html>", headers: { "Content-Type": "text/html" } }));
    const error = await api.listWorkspaces(CONN, { fetch: kaneo.fetch }).catch((e) => e);
    expect(error.message).toContain("did not answer like Kaneo's API");
  });
});

describe("the guard runs on every request", () => {
  test("with no allowlist, a base URL inside our network is refused before anything is sent, and the message names neither it nor a key", async () => {
    for (const base_url of ["https://127.0.0.1", "https://10.0.0.5/kaneo", "https://169.254.169.254", "https://localhost", "http://kaneo.example.com"]) {
      const kaneo = fakeKaneo(() => ({ body: [] }));
      const error = await api.listWorkspaces({ token: TOKEN, endpoint: { base_url, headers: HEADERS } }, { fetch: kaneo.fetch }).catch((e) => e);
      expect(error, base_url).toBeInstanceOf(Error);
      expect(kaneo.calls, base_url).toEqual([]);
      expect(leaks(error.message), base_url).toEqual([]);
      expect(error.message).not.toContain("10.0.0.5");
    }
  });

  test("a public name that resolves to a private address is refused too", async () => {
    const kaneo = fakeKaneo(() => ({ body: [] }));
    const error = await api.listWorkspaces(CONN, { fetch: kaneo.fetch, resolve: async () => ["10.0.0.5"] }).catch((e) => e);
    expect(error.message).toContain("not reachable from codecast's servers");
    expect(kaneo.calls).toEqual([]);
    expect(leaks(error.message)).toEqual([]);
  });

  test("a redirect is an error and is not followed, whoever it points at", async () => {
    const kaneo = fakeKaneo(() => ({ status: 302, text: "", headers: { Location: "https://elsewhere.example.org/steal" } }));
    const error = await api.listWorkspaces(CONN, { fetch: kaneo.fetch }).catch((e) => e);
    expect(error.message).toContain("redirect");
    expect(kaneo.calls).toHaveLength(1);
    expect(leaks(error.message)).toEqual([]);
  });

  test("the operator's allowlist lets a listed private Kaneo through, and only that", async () => {
    const realWarn = console.warn;
    console.warn = () => {};
    process.env.ISSUE_SYNC_ALLOWED_PRIVATE_HOSTS = "10.50.0.0/16";
    try {
      const kaneo = fakeKaneo(() => ({ body: [{ id: "ws_1", name: "Acme" }] }));
      const listed = { token: TOKEN, endpoint: { base_url: "https://10.50.1.2", headers: HEADERS } };
      expect(await api.listWorkspaces(listed, { fetch: kaneo.fetch })).toHaveLength(1);
      const other = { token: TOKEN, endpoint: { base_url: "https://10.51.1.2", headers: HEADERS } };
      await expect(api.listWorkspaces(other, { fetch: kaneo.fetch })).rejects.toThrow("not reachable");
    } finally {
      console.warn = realWarn;
    }
  });
});

describe("validateKaneoKey", () => {
  test("a key that sees workspaces is the proof, and the label is their names", async () => {
    const kaneo = fakeKaneo(() => ({ body: [{ id: "ws_1", name: "Acme" }, { id: "ws_2", name: "Side" }] }));
    expect(await api.validateKaneoKey(CONN, { fetch: kaneo.fetch })).toEqual({ ok: true, label: "Acme, Side", account_id: "ws_1" });
  });

  test("a label is capped, since every teammate reads it on the card", async () => {
    const kaneo = fakeKaneo(() => ({ body: [{ id: "ws_1", name: "A".repeat(500) }, { id: "ws_2", name: "B".repeat(500) }] }));
    const res = await api.validateKaneoKey(CONN, { fetch: kaneo.fetch });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.label.length).toBeLessThanOrEqual(80);
  });

  test("a refused key, a page that is not Kaneo, and a key that sees nothing each say so without a secret", async () => {
    const run = async (answer: any) => await api.validateKaneoKey(CONN, { fetch: fakeKaneo(() => answer).fetch });
    const refused = await run({ status: 401, body: { message: `no ${TOKEN}` } });
    expect(refused).toEqual({ ok: false, error: "Kaneo refused the key (401)" });
    const notKaneo = await run({ body: { hello: "world" } });
    expect(notKaneo.ok).toBe(false);
    const none = await run({ body: [] });
    expect(none).toEqual({ ok: false, error: "That key can see no Kaneo workspace" });
    const broken = await run({ status: 500, body: { message: `boom ${GATEWAY_SECRET}` } });
    expect(broken.ok).toBe(false);
    if (!broken.ok) expect(leaks(broken.error)).toEqual([]);
  });
});

test("the client has no way to the network but endpointRequest, and names the key as a secret", () => {
  const source = readFileSync(join(import.meta.dir, "kaneoApi.ts"), "utf8");
  expect(source.match(/\bfetch\(/g) ?? []).toEqual([]);
  expect(source.match(/endpointRequest\(/g)).toHaveLength(1);
  expect(source).toMatch(/secrets:\s*\[conn\.token\]/);
});

describe("looking at one task", () => {
  const look = (answer: { status?: number; body?: unknown; text?: string }) => api.lookAtTask(CONN, "task_1", { fetch: fakeKaneo(() => answer).fetch });

  test("a task is a task", async () => {
    expect(await look({ body: { id: "task_1", projectId: "p" } })).toEqual({ found: "task", raw: { id: "task_1", projectId: "p" } });
  });

  test("only a 404 says there is none", async () => {
    expect(await look({ status: 404, body: { message: "Task not found" } })).toEqual({ found: "none" });
  });

  test("an empty body, null, a list, a bare object and a task with no id are no task and no 404", async () => {
    for (const text of ["", "null", "[]", "{}", '{"projectId":"p"}', '{"id":""}', '{"id":7}']) {
      expect(await look({ status: 200, text })).toEqual({ found: "unreadable" });
    }
  });

  test("any other failure throws", async () => {
    for (const status of [401, 429, 500, 502]) {
      const error = await look({ status, body: { message: "no" } }).catch((e) => e);
      expect(error).toBeInstanceOf(api.KaneoApiError);
      expect(error.status).toBe(status);
    }
  });
});

describe("remote text that is stored and shown", () => {
  test("a label is scrubbed whole and then cut, so a secret the cut would split is gone", () => {
    for (const at of [60, 70, 76, 78, 79, 80]) {
      const label = api.safeLabel(CONN, `${"n".repeat(at)}${TOKEN}${GATEWAY_SECRET} tail`);
      expect(label.length).toBeLessThanOrEqual(80);
      expect(SECRETS.filter((s) => label.includes(s))).toEqual([]);
      for (let i = 0; i + 6 <= TOKEN.length; i++) expect(label.includes(TOKEN.slice(i, i + 6))).toBe(false);
    }
  });

  test("an ordinary name passes as it is", () => {
    expect(api.safeLabel(CONN, "Acme / Web")).toBe("Acme / Web");
  });
});

describe("how long Kaneo says to wait", () => {
  const NOW = Date.parse("2026-12-16T10:00:00Z");

  test("seconds, or an HTTP date, and nothing else", () => {
    expect(api.parseRetryAfter("30", NOW)).toBe(30_000);
    expect(api.parseRetryAfter(" 1.5 ", NOW)).toBe(1_500);
    expect(api.parseRetryAfter(new Date(NOW + 45_000).toUTCString(), NOW)).toBe(45_000);
    expect(api.parseRetryAfter(new Date(NOW - 45_000).toUTCString(), NOW)).toBe(0);
    for (const bad of ["", "soon", "-5", "1e9", "30s", "99999999999999", null, undefined]) expect(api.parseRetryAfter(bad as any, NOW)).toBeUndefined();
  });

  test("an error carries it, whatever the status", async () => {
    for (const [status, header] of [[429, "30"], [503, "7"]] as const) {
      const kaneo = fakeKaneo(() => ({ status, body: {}, headers: { "Retry-After": header } }));
      const error = await api.patchTask(CONN, "task_1", { title: "x" }, { fetch: kaneo.fetch }).catch((e) => e);
      expect(error.status).toBe(status);
      expect(error.retryAfterMs).toBe(Number(header) * 1000);
    }
    const none = fakeKaneo(() => ({ status: 429, body: {} }));
    expect((await api.getTask(CONN, "t", { fetch: none.fetch }).catch((e) => e)).retryAfterMs).toBeUndefined();
  });
});
