// `cast publish ls` and every management verb (set, links, versions, open)
// read /cli/artifacts/list. Returning every page with its stats and comments
// went over Convex's 4096-read limit on an account with thousands of pages
// (ct-102829), so the list is bounded and a target resolves on the server.
// convex-test does not enforce the read limit, so the cost tests count the
// documents each call reads through a wrapped ctx.db.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { listFromCLI } from "./artifacts";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(300_000);

const READ_LIMIT = 4096;

async function setup(pages: number) {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" } as any);
    const other = await ctx.db.insert("users", { name: "Oz", email: "oz@else.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken("tok_owner"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev1" } as any);
    await ctx.db.insert("devices", { user_id: owner, device_id: "dev1", label: "mac", platform: "darwin", last_seen: 1 } as any);
    const storage_id = await ctx.storage.store(new Blob(["<h1>x</h1>"]));
    const page = (user: any, i: number, source_path: string) =>
      ctx.db.insert("artifacts", {
        slug: `slug-${user === owner ? "a" : "o"}-${i}`, user_id: user, title: `Page ${i}`, source_path,
        storage_id, size: 10, version: 1, owner_key: `ok-${i}`, created_at: i, updated_at: i,
      } as any);
    for (let i = 0; i < pages; i++) await page(owner, i, `/w/p${i}/index.html`);
    await page(other, 0, "/w/p0/index.html");
  });
  return { t, api_token: presentToken("tok_owner", "dev1") };
}

/** Call listFromCLI against a ctx.db that counts every document it hands back. */
async function listCounted(t: any, args: Record<string, unknown>): Promise<{ res: any; reads: number }> {
  return await t.run(async (ctx: any) => {
    let reads = 0;
    const count = (out: any) => { reads += Array.isArray(out) ? out.length : out ? 1 : 0; return out; };
    const wrapQuery = (q: any): any => new Proxy(q, {
      get(target, prop) {
        const value = target[prop];
        if (typeof value !== "function") return value;
        if (prop === "paginate") return async (...a: any[]) => { const out = await value.apply(target, a); count(out.page); return out; };
        if (prop === "first" || prop === "take" || prop === "collect" || prop === "unique") return async (...a: any[]) => count(await value.apply(target, a));
        return (...a: any[]) => wrapQuery(value.apply(target, a));
      },
    });
    const db = new Proxy(ctx.db, {
      get(target, prop) {
        if (prop === "query") return (table: string) => wrapQuery(target.query(table));
        if (prop === "get") return async (id: any) => count(await target.get(id));
        const value = target[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await (listFromCLI as any)._handler({ ...ctx, db }, args);
    return { res, reads };
  });
}

describe("listFromCLI", () => {
  test("the bare list is the newest pages, bounded, and says it is truncated", async () => {
    const { t, api_token } = await setup(260);
    const { res } = await listCounted(t, { api_token });
    expect(res.artifacts.length).toBe(200);
    expect(res.truncated).toBe(true);
    expect(res.artifacts[0].slug).toBe("slug-a-259");
  });

  test("a target resolves on the server, even a page past the list's bound", async () => {
    const { t, api_token } = await setup(260);
    const slugs = async (args: Record<string, unknown>) => (await listCounted(t, { api_token, ...args })).res.artifacts.map((r: any) => r.slug);
    expect(await slugs({ target: "slug-a-0" })).toEqual(["slug-a-0"]);
    expect(await slugs({ target: "p1/index.html", path: "/w/p1/index.html" })).toEqual(["slug-a-1"]);
    expect(await slugs({ target: "p2/index.html" })).toEqual(["slug-a-2"]);
    // Another user's page never resolves.
    expect(await slugs({ target: "slug-o-0" })).toEqual([]);
  });

  test("past the scan bound, an ambiguous suffix and a miss stay well under the read limit and say what they covered", async () => {
    const { t, api_token } = await setup(2100);

    const many = await listCounted(t, { api_token, target: "index.html" });
    expect(many.res.matched).toBe(2000);
    expect(many.res.artifacts.length).toBe(20);
    expect(many.reads).toBeLessThan(READ_LIMIT * 0.6);

    const miss = await listCounted(t, { api_token, target: "p5/index.html" });
    expect(miss.res.artifacts).toEqual([]);
    expect(miss.res.scan_limited).toBe(true);
    expect(miss.reads).toBeLessThan(READ_LIMIT * 0.6);

    const list = await listCounted(t, { api_token });
    expect(list.reads).toBeLessThan(READ_LIMIT * 0.6);
  });

  describe("with all", () => {
    /** Follow the cursor to the end; `between` runs after each request but the last. */
    async function listAll(t: any, args: Record<string, unknown>, between: (request: number) => Promise<void> = async () => {}) {
      const rows: any[] = [];
      let cursor: string | null = null;
      for (let request = 1; ; request++) {
        const { res, reads } = await listCounted(t, { ...args, all: true, ...(cursor ? { cursor } : {}) });
        expect(reads).toBeLessThan(READ_LIMIT * 0.6);
        rows.push(...res.artifacts);
        cursor = res.next_cursor;
        if (cursor === null) return { rows, requests: request };
        await between(request);
      }
    }
    const patch = (t: any, slug: string, set: Record<string, unknown>) =>
      t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first())._id, set));

    test("lists every page exactly once, though pages are updated, published and unpublished during the listing", async () => {
      const { t, api_token } = await setup(450);
      const { rows, requests } = await listAll(t, { api_token }, async (request) => {
        if (request !== 1) return;
        // One already listed and one still to come are republished: by last update both would now be newest.
        await patch(t, "slug-a-3", { updated_at: 9_000, title: "again" });
        await patch(t, "slug-a-440", { updated_at: 9_001, title: "again" });
        await t.run(async (ctx: any) => {
          const bySlug = (slug: string) => ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", slug)).first();
          await ctx.db.delete((await bySlug("slug-a-0"))._id);
          const { _id, _creationTime, ...copy } = await bySlug("slug-a-1");
          await ctx.db.insert("artifacts", { ...copy, slug: "slug-a-new" });
        });
      });
      expect(requests).toBe(3);
      const slugs = rows.map((r) => r.slug);
      expect(slugs.length).toBe(451);
      expect(new Set(slugs)).toEqual(new Set([...Array.from({ length: 450 }, (_, i) => `slug-a-${i}`), "slug-a-new"]));
      expect(rows.find((r) => r.slug === "slug-a-440").title).toBe("again");
    });

    test("a row names owner, gate and views, and carries no link that can change the page unless asked", async () => {
      const { t, api_token } = await setup(6);
      await patch(t, "slug-a-1", { password_hash: "h" });
      await patch(t, "slug-a-2", { email_gate: true, password_hash: "h", expires_at: Date.now() + 60_000 });
      await patch(t, "slug-a-3", { expires_at: 5 });
      await t.run(async (ctx: any) => ctx.db.patch((await ctx.db.query("artifacts").withIndex("by_slug", (q: any) => q.eq("slug", "slug-a-4")).first())._id, {
        team_gate: await ctx.db.insert("teams", { name: "Acme", created_at: 1 } as any), edit_mode: "link", edit_key: "ek-4",
      }));
      const { rows } = await listAll(t, { api_token });
      expect(rows.map((r) => r.gate)).toEqual(["none", "password", "password+email", "expired", "team only", "none"]);
      expect(rows[0]).toMatchObject({ slug: "slug-a-0", title: "Page 0", owner: "ada@acme.dev", created_at: 0, updated_at: 0, views: 0 });
      expect(JSON.stringify(rows)).not.toMatch(/ok-|ek-4|manage_url|edit_url/);

      const asked = (await listAll(t, { api_token, manage_urls: true })).rows;
      expect(asked[4].manage_url).toEndWith("#o=ok-4");
      expect(asked[4].edit_url).toEndWith("#ed=ek-4");
    });

    test("another account's cursor, and a bad token, open nothing", async () => {
      const { t, api_token } = await setup(201);
      const { res } = await listCounted(t, { api_token, all: true });
      await t.run(async (ctx: any) => {
        const other = await ctx.db.query("users").filter((q: any) => q.eq(q.field("email"), "oz@else.dev")).first();
        await ctx.db.insert("api_tokens", { user_id: other._id, token_hash: await hashToken("tok_other"), name: "pc", created_at: 1, last_used_at: 1, device_id: "dev2" });
        await ctx.db.insert("devices", { user_id: other._id, device_id: "dev2", label: "pc", platform: "linux", last_seen: 1 });
      });
      const theirs = await listCounted(t, { api_token: presentToken("tok_other", "dev2"), all: true, cursor: res.next_cursor }).catch(() => ({ res: { artifacts: [] } }));
      expect(theirs.res.artifacts.filter((r: any) => r.slug.startsWith("slug-a-"))).toEqual([]);
      expect((await listCounted(t, { api_token: "nope", all: true })).res).toEqual({ error: "Unauthorized" });
    });
  });
});
