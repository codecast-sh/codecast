// Published pages, plan links and dashboard queries: who may change or read what.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";
import { kTokenFor, passwordHash, passwordMatches, storedPassword } from "./lib/artifactGates";
import { dashboard } from "@codecast/shared/artifacts";

setDefaultTimeout(120_000);

const TOKEN = "publisher-token";

async function team() {
  const t = convexTest(schema, allModules);
  const ids = await t.run(async (ctx) => {
    const user = (name: string) => ctx.db.insert("users", { name, email: `${name.toLowerCase()}@pies.dev`, emailVerificationTime: 1 } as any);
    const [rosa, max, out] = [await user("Rosa"), await user("Max"), await user("Out")];
    const pies = await ctx.db.insert("teams", { name: "Pies", invite_code: "PIES1234", created_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: rosa, team_id: pies, role: "admin", joined_at: 1 } as any);
    await ctx.db.insert("team_memberships", { user_id: max, team_id: pies, role: "member", joined_at: 1 } as any);
    await ctx.db.insert("api_tokens", { user_id: max, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: Date.now() } as any);
    return { rosa, max, out, pies };
  });
  return { t, ...ids, as: (user: Id<"users">) => t.withIdentity({ subject: `${user}|s` }) };
}

describe("a stored video or sound", () => {
  const realFetch = globalThis.fetch;
  const env = { R2_ENDPOINT: "https://r2.example.test", R2_ACCESS_KEY_ID: "id", R2_SECRET_ACCESS_KEY: "test" };
  const before: Record<string, string | undefined> = {};
  beforeEach(() => { for (const [k, v] of Object.entries(env)) { before[k] = process.env[k]; process.env[k] = v; } });
  afterEach(() => {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(env)) before[k] === undefined ? delete process.env[k] : (process.env[k] = before[k]);
  });

  const ask = async (stored: number | null, size: number, status = 404, asks: object = { create_only: true }) => {
    const { t } = await team();
    globalThis.fetch = (async () => new Response(null, stored === null ? { status } : { status: 200, headers: { "content-length": String(stored) } })) as any;
    const res = await t.fetch("/cli/media/sign", { method: "POST", body: JSON.stringify({ api_token: TOKEN, sha256: "a".repeat(64), size, ext: "mp4", ...asks }) });
    return { status: res.status, body: await res.json() };
  };

  test("only a definitive 404 permits signing a write", async () => {
    for (const status of [301, 403, 429, 500]) {
      const result = await ask(null, 500, status);
      expect(result.status).toBe(503);
      expect(result.body.upload_url).toBeUndefined();
    }
  });

  test("every outstanding write requires the create-only header", async () => {
    for (const size of [500, 499]) {
      const { body } = await ask(null, size);
      expect(new URL(body.upload_url).searchParams.get("X-Amz-SignedHeaders")).toBe("host;if-none-match");
    }
  });

  test("a CLI that does not send the create-only header gets an address of its own each time", async () => {
    const [one, two] = [(await ask(null, 500, 404, {})).body, (await ask(null, 500, 404, {})).body];
    for (const body of [one, two]) {
      expect(new URL(body.upload_url).searchParams.get("X-Amz-SignedHeaders")).toBe("host");
      expect(body.url).toMatch(/\/media\/[a-f0-9]{64}\.mp4$/);
      expect(body.url).not.toContain("a".repeat(64));
      expect(new URL(body.upload_url).pathname.endsWith(new URL(body.url).pathname.split("/").pop()!)).toBe(true);
    }
    expect(one.url).not.toBe(two.url);
    expect((await ask(500, 500, 404, {})).body).toMatchObject({ exists: true });
    expect((await ask(500, 499, 404, {})).body.upload_url).toBeUndefined();
  });

  test("is never handed out for writing again, whatever size is claimed", async () => {
    const other = await ask(500, 499);
    expect(other.body.upload_url).toBeUndefined();
    expect(other.status).toBe(409);
  });

  test("is reused at its own size, and a new one gets an upload address", async () => {
    expect((await ask(500, 500)).body).toMatchObject({ exists: true });
    expect((await ask(null, 500)).body).toMatchObject({ exists: false, upload_url: expect.stringContaining("media/") });
  });
});

describe("a page password", () => {
  test("the unlock key does not follow from the password and the address", async () => {
    const stored = await storedPassword("pie", "slug123456");
    expect(await kTokenFor(stored, "slug123456")).not.toBe(await kTokenFor(await passwordHash("pie", "slug123456"), "slug123456"));
    expect(await passwordMatches(stored, "pie", "slug123456")).toBe(true);
    expect(await passwordMatches(stored, "cake", "slug123456")).toBe(false);
  });

  test("one set before still opens, and setting the same password again keeps the links given out", async () => {
    const old = await passwordHash("pie", "slug123456");
    expect(await passwordMatches(old, "pie", "slug123456")).toBe(true);
    const stored = await storedPassword("pie", "slug123456");
    expect(await storedPassword("pie", "slug123456", stored)).toBe(stored);
    expect(await storedPassword("cake", "slug123456", stored)).not.toBe(stored);
  });
});

describe("attaching a teammate's page", () => {
  test("a teammate cannot take a page off the task its owner put it on", async () => {
    const { t, rosa, max, pies } = await team();
    const { page, first } = await t.run(async (ctx) => {
      const task = (short_id: string, user_id: any, extra: any) => ctx.db.insert("tasks", { user_id, short_id, title: short_id, status: "open", task_type: "task", priority: "medium", created_at: 1, updated_at: 1, ...extra } as any);
      const first = await task("ct-1", rosa, { team_id: pies, workspace: `team:${pies}` });
      await task("ct-2", max, { workspace: `user:${max}` });
      const storage_id = await ctx.storage.store(new Blob(["<p>x</p>"]));
      const page = await ctx.db.insert("artifacts", { user_id: rosa, slug: "pageabc123", title: "Page", storage_id, size: 1, version: 1, task_id: first, workspace: `team:${pies}`, created_at: 1, updated_at: 1 } as any);
      return { page, first };
    });
    const r: any = await t.mutation(api.artifacts.attachFromCLI, { api_token: TOKEN, slug: "pageabc123", task: "ct-2" });
    expect(r.error).toContain("already attached");
    expect(await t.run((ctx) => ctx.db.get(page))).toMatchObject({ task_id: first, workspace: `team:${pies}` });
    // The same task again, at a later station, is still theirs to record.
    expect(await t.mutation(api.artifacts.attachFromCLI, { api_token: TOKEN, slug: "pageabc123", task: "ct-1", station: "in_review" })).toMatchObject({ ok: true });
  });
});

describe("a session started on a plan", () => {
  const start = async (whose: "rosa" | "max") => {
    const s = await team();
    const plan = await s.t.run((ctx) => ctx.db.insert("plans", { user_id: s[whose], short_id: "pl-1", title: "Plan", status: "active", created_at: 1, updated_at: 1, workspace: `user:${s[whose]}` } as any));
    await s.as(s.max).mutation(api.dispatch.dispatch, { action: "createSession", args: [{ agent_type: "claude_code", session_id: "stub-1", project_path: "/Users/max/pies", linked_object: { type: "plan", id: plan } }] });
    const conv = await s.t.run((ctx) => ctx.db.query("conversations").withIndex("by_session_id", (q) => q.eq("session_id", "stub-1")).first());
    return { plan, conv };
  };
  test("holds the plan only when the person can open it", async () => {
    const theirs = await start("rosa");
    expect(theirs.conv).not.toBeNull();
    expect(theirs.conv!.active_plan_id).toBeUndefined();
    const own = await start("max");
    expect(own.conv!.active_plan_id).toBe(own.plan);
  });
});

describe("a dashboard block", () => {
  test("reads with the rights of the person who wrote it, whoever opens the dashboard first", async () => {
    const { t, rosa, max, pies, as } = await team();
    const dash = await t.run((ctx) => ctx.db.insert("docs", { user_id: rosa, team_id: pies, workspace: `team:${pies}`, content: "", source: "human", created_at: 1, updated_at: 1, title: "Numbers", doc_type: "dashboard" } as any));
    const block = { kind: "kpi", order: 1, title: "Mine", query: { source: "usage", args: { days: 7, group_by: "person" } }, field: "spend", agg: "sum" };
    await as(max).mutation(api.liveArtifacts.apply, { doc_id: dash, layer: "main", ops: [{ k: "b:1", put: block }] } as any);
    const q = dashboard.blockQuery(block as any)!;
    expect(q).toBeTruthy();
    await as(rosa).mutation(api.dataRefresh.want, { doc_id: dash, queries: [q as any] });
    const rows = await t.run((ctx) => ctx.db.query("data_queries").collect());
    expect(rows.map((r) => r.owner_user_id)).toEqual([max]);
  });
});
