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
});
