import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hmacSha256Hex } from "../hmac";
import { ISSUE_ADAPTERS, adapterFor } from "./index";
import type { AdapterSource, NewTaskInfo, TaskPushInfo } from "./types";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const SOURCE = (over: Partial<AdapterSource>): AdapterSource => ({ provider: "linear", kind: "linear_team", external_id: "team_1", user_id: "u1" as any, ...over });

describe("registry", () => {
  test("every provider the schema names has an adapter that names itself", () => {
    expect(Object.keys(ISSUE_ADAPTERS).sort()).toEqual(["github", "jira", "kaneo", "linear"]);
    for (const [id, adapter] of Object.entries(ISSUE_ADAPTERS)) expect(adapter.id).toBe(id as any);
  });

  test("an id nobody registered throws rather than falling through to a default", () => {
    expect(() => adapterFor("gitlab" as any)).toThrow('No issue provider adapter for "gitlab"');
    expect(() => adapterFor("toString")).toThrow();
  });

  test("neither the OAuth nor the installation based provider takes a custom endpoint, the self-hosted one does", () => {
    expect(adapterFor("linear").customEndpoint).toBe(false);
    expect(adapterFor("github").customEndpoint).toBe(false);
    expect(adapterFor("kaneo").customEndpoint).toBe(true);
    expect(adapterFor("jira").customEndpoint).toBe(true);
  });
});

describe("the engine does not branch on a provider", () => {
  test("issueSync.ts calls through the adapter: no comparison against a provider id", () => {
    const source = readFileSync(join(import.meta.dir, "..", "..", "issueSync.ts"), "utf8");
    expect(source).not.toMatch(/provider\s*[!=]==\s*["'](linear|github)["']/);
    expect(source).not.toMatch(/import \* as linearApi/);
  });
});

describe("one GitHub signature check", () => {
  const http = readFileSync(join(import.meta.dir, "..", "..", "http.ts"), "utf8");

  test("both GitHub routes and the adapter verify through verifyGithubSignature, and none keeps its own compare", () => {
    expect(http.match(/verifyGithubSignature\(/g)?.length).toBe(2);
    expect(http).not.toMatch(/timingSafeEqualHex\(signature/);
    expect(readFileSync(join(import.meta.dir, "github.ts"), "utf8")).toContain("verifyGithubSignature(");
  });

  test("the verdicts", async () => {
    const { verifyGithubSignature } = await import("../hmac");
    const sig = "sha256=" + (await hmacSha256Hex("s", "body"));
    expect(await verifyGithubSignature("s", "body", sig)).toBe("ok");
    expect(await verifyGithubSignature(undefined, "body", sig)).toBe("no_secret");
    expect(await verifyGithubSignature("", "body", sig)).toBe("no_secret");
    expect(await verifyGithubSignature("s", "body", null)).toBe("no_signature");
    expect(await verifyGithubSignature("s", "body", "")).toBe("no_signature");
    expect(await verifyGithubSignature("s", "body", "sha256=00")).toBe("bad_signature");
    expect(await verifyGithubSignature("s", "body2", sig)).toBe("bad_signature");
    // The secret is judged first, as both routes do.
    expect(await verifyGithubSignature(undefined, "body", null)).toBe("no_secret");
  });
});

describe("linear verifyWebhook", () => {
  const secret = "lin_secret";
  const now = 1_760_000_000_000;
  const body = (ts: number) => JSON.stringify({ type: "Issue", action: "create", data: { id: "i1" }, webhookTimestamp: ts });
  const req = async (raw: string, over: Partial<{ secret: string | undefined; sig: string | null; now: number }> = {}) => {
    const sig = "sig" in over ? over.sig! : await hmacSha256Hex(secret, raw);
    return adapterFor("linear").verifyWebhook({
      rawBody: raw,
      header: (n) => (n.toLowerCase() === "linear-signature" ? sig : null),
      secret: "secret" in over ? over.secret : secret,
      now: over.now ?? now,
    });
  };

  test("a signed, fresh delivery is accepted and its payload handed on", async () => {
    const raw = body(now - 1000);
    const v = await req(raw);
    expect(v).toEqual({ ok: true, payload: JSON.parse(raw) });
  });

  test("an unset secret is our misconfiguration: 500, so the sender retries", async () => {
    expect(await req(body(now), { secret: undefined })).toEqual({ ok: false, status: 500, error: "Webhook not configured" });
    expect(await req(body(now), { secret: "" })).toMatchObject({ ok: false, status: 500 });
  });

  test("a wrong or missing signature is 401, before the body is read", async () => {
    expect(await req(body(now), { sig: "00" })).toEqual({ ok: false, status: 401, error: "Invalid signature" });
    expect(await req(body(now), { sig: null })).toMatchObject({ ok: false, status: 401 });
    expect(await req("not json", { sig: "00" })).toMatchObject({ ok: false, status: 401 });
  });

  test("a signed body that is not JSON is 400", async () => {
    expect(await req("not json")).toEqual({ ok: false, status: 400, error: "Invalid JSON" });
  });

  test("a signed delivery outside the 60s replay window, or without a timestamp, is 401", async () => {
    expect(await req(body(now - 61_000))).toEqual({ ok: false, status: 401, error: "Stale timestamp" });
    expect(await req(body(now + 61_000))).toMatchObject({ ok: false, status: 401 });
    expect(await req(JSON.stringify({ type: "Issue" }))).toMatchObject({ ok: false, status: 401 });
    expect(await req(body(now - 59_000))).toMatchObject({ ok: true });
  });
});

describe("github verifyWebhook", () => {
  const secret = "gh_secret";
  const raw = JSON.stringify({ action: "opened", issue: { number: 1 } });
  const req = async (over: Partial<{ secret: string | undefined; sig: string | null; raw: string }> = {}) => {
    const text = over.raw ?? raw;
    const sig = "sig" in over ? over.sig! : "sha256=" + (await hmacSha256Hex(secret, text));
    return adapterFor("github").verifyWebhook({
      rawBody: text,
      header: (n) => (n.toLowerCase() === "x-hub-signature-256" ? sig : null),
      secret: "secret" in over ? over.secret : secret,
    });
  };

  test("a delivery signed over the exact bytes is accepted", async () => {
    expect(await req()).toEqual({ ok: true, payload: JSON.parse(raw) });
  });

  test("an unset secret is 500", async () => {
    expect(await req({ secret: undefined })).toEqual({ ok: false, status: 500, error: "Webhook not configured" });
  });

  test("a missing signature is 401 'Missing signature', as the github-app route answers it", async () => {
    for (const sig of [null, ""]) {
      expect(await req({ sig }), String(sig)).toEqual({ ok: false, status: 401, error: "Missing signature" });
    }
  });

  test("an unprefixed, wrong or tampered signature is 401 'Invalid signature'", async () => {
    const good = "sha256=" + (await hmacSha256Hex(secret, raw));
    for (const sig of [good.slice("sha256=".length), "sha256=00", good.toUpperCase()]) {
      expect(await req({ sig }), String(sig)).toEqual({ ok: false, status: 401, error: "Invalid signature" });
    }
    expect(await req({ sig: good, raw: raw + " " })).toMatchObject({ ok: false, status: 401 });
  });

  test("a signed body that is not JSON is 400", async () => {
    const text = "not json";
    expect(await req({ raw: text, sig: "sha256=" + (await hmacSha256Hex(secret, text)) })).toEqual({ ok: false, status: 400, error: "Invalid JSON" });
  });
});

describe("pull", () => {
  const conn = { token: "tok" };

  test("linear applies each issue with its comments as pages arrive, and resumes from the cursor at the page cap", async () => {
    const pages = [
      { nodes: [{ id: "a", identifier: "L-1", title: "A", updatedAt: "2026-01-01T00:00:00Z", state: { type: "started", name: "Doing" }, comments: { nodes: [{ id: "c1", body: "hi", issue: { id: "a" }, createdAt: "2026-01-01T00:00:00Z" }] } }], pageInfo: { hasNextPage: true, endCursor: "cur1" } },
      { nodes: [{ id: "b", identifier: "L-2", title: "B", updatedAt: "2026-01-01T00:00:00Z", state: { type: "started", name: "Doing" } }], pageInfo: { hasNextPage: true, endCursor: "cur2" } },
    ];
    const calls: any[] = [];
    globalThis.fetch = (async (_url: any, init: any) => {
      const body = JSON.parse(init.body);
      calls.push(body.variables);
      return new Response(JSON.stringify({ data: { issues: pages[calls.length - 1] } }));
    }) as any;
    const applied: Array<[string, number]> = [];
    const out = await adapterFor("linear").pull(conn, SOURCE({ kind: "linear_team" }), { since: 5, resume: { after: "start" }, maxPages: 2 }, async (issue, comments) => { applied.push([issue.id, comments.length]); });
    expect(applied).toEqual([["a", 1], ["b", 0]]);
    expect(calls.map((c) => c.after)).toEqual(["start", "cur1"]);
    expect(out).toEqual({ next: { after: "cur2" } });
  });

  test("linear with no further page returns no resume point", async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({ data: { issues: { nodes: [], pageInfo: { hasNextPage: false } } } }))) as any;
    expect(await adapterFor("linear").pull(conn, SOURCE({}), { resume: {}, maxPages: 3 }, async () => {})).toEqual({});
  });

  test("github counts a full page of pull requests as a full page, and resumes at the next page number", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, node_id: `n${i}`, title: "t", state: "open", pull_request: {}, updated_at: "2026-01-01T00:00:00Z", labels: [] }));
    const urls: string[] = [];
    globalThis.fetch = (async (url: any) => { urls.push(String(url)); return new Response(JSON.stringify(full)); }) as any;
    const applied: string[] = [];
    const out = await adapterFor("github").pull(conn, SOURCE({ provider: "github", kind: "github_repo", external_id: "o/r" }), { resume: { page: 3 }, maxPages: 2 }, async (i) => { applied.push(i.id); });
    expect(applied).toEqual([]);
    expect(urls.map((u) => new URL(u).searchParams.get("page"))).toEqual(["3", "4"]);
    expect(out).toEqual({ next: { page: 5 } });
  });
});

describe("push", () => {
  const info = (over: Partial<TaskPushInfo> & { provider?: "linear" | "github" } = {}): TaskPushInfo => ({
    external: { provider: over.provider ?? "github", id: "x", identifier: "o/r#1", repo: "o/r", number: 1 },
    title: "T", description: "D", status: "todo", labels: [], assignee_cleared: false, assignee_emails: [], ...over,
  });
  const none = new Set<string>();

  test("nothing selected is skipped before any request", async () => {
    globalThis.fetch = (async () => { throw new Error("no request expected"); }) as any;
    expect(await adapterFor("github").pushTask({}, { token: "t" }, info(), none)).toEqual({ skipped: "nothing_to_push" });
    expect(await adapterFor("linear").pushTask({}, { token: "t" }, info({ provider: "linear" }), none)).toEqual({ skipped: "nothing_to_push" });
  });

  test("a github task with no repo or number is skipped, a github comment too", async () => {
    globalThis.fetch = (async () => { throw new Error("no request expected"); }) as any;
    const orphan = info();
    orphan.external = { provider: "github", id: "x", identifier: "x" };
    expect(await adapterFor("github").pushTask({}, { token: "t" }, orphan, new Set(["title"]))).toEqual({ skipped: "no_repo" });
    expect(await adapterFor("github").pushComment({ token: "t" }, orphan.external, "hi")).toBeNull();
  });

  test("a linear create without a team is skipped, a github create posts the issue", async () => {
    const newInfo: NewTaskInfo = { title: "T", description: "", status: "todo", labels: [], assignee_emails: [] };
    globalThis.fetch = (async () => { throw new Error("no request expected"); }) as any;
    expect(await adapterFor("linear").createIssue({}, { token: "t" }, SOURCE({ kind: "linear_project", external_key: undefined }), newInfo)).toEqual({ skipped: "no_linear_team" });
    globalThis.fetch = (async (_u: any, init: any) => new Response(JSON.stringify({ node_id: "N1", number: 7, title: JSON.parse(init.body).title, html_url: "https://github.com/o/r/issues/7", state: "open", labels: [], updated_at: "2026-01-01T00:00:00Z" }))) as any;
    const out: any = await adapterFor("github").createIssue({}, { token: "t" }, SOURCE({ provider: "github", kind: "github_repo", external_id: "o/r" }), newInfo);
    expect(out.issue).toMatchObject({ provider: "github", id: "N1", identifier: "o/r#7" });
  });
});

describe("normalizers", () => {
  test("github needs its repository and its issue, linear does not", () => {
    expect(() => adapterFor("github").normalizeIssue({})).toThrow();
    expect(() => adapterFor("github").normalizeComment({})).toThrow();
    expect(adapterFor("linear").normalizeIssue({ id: "i", identifier: "L-1", title: "t", updatedAt: "2026-01-01T00:00:00Z", state: { type: "started", name: "x" } })).toMatchObject({ provider: "linear", id: "i" });
  });
});
