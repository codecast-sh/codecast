// `cast publish ls` and every management verb (set, links, versions, open)
// read /cli/artifacts/list. Returning every page with its stats and comments
// went over Convex's 4096-read limit on an account with thousands of pages
// (ct-102829), so the list is bounded and a target resolves on the server.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { api } from "./_generated/api";
import { allModules } from "./testModules.testkit";
import { hashToken } from "./apiTokens";

setDefaultTimeout(120_000);

const PAGES = 260;

async function setup() {
  const t = convexTest(schema, allModules);
  const owner = await t.run(async (ctx) => {
    const owner = await ctx.db.insert("users", { name: "Ada", email: "ada@acme.dev" } as any);
    const other = await ctx.db.insert("users", { name: "Oz", email: "oz@else.dev" } as any);
    await ctx.db.insert("api_tokens", { user_id: owner, token_hash: await hashToken("tok_owner"), name: "mac", created_at: 1, last_used_at: 1, device_id: "dev1" } as any);
    await ctx.db.insert("devices", { user_id: owner, device_id: "dev1", label: "mac", platform: "darwin", last_seen: 1 } as any);
    const storage_id = await ctx.storage.store(new Blob(["<h1>x</h1>"]));
    const page = (user: any, i: number, source_path: string) =>
      ctx.db.insert("artifacts", {
        slug: `slug-${user === owner ? "a" : "o"}-${i}`,
        user_id: user,
        title: `Page ${i}`,
        source_path,
        storage_id,
        size: 10,
        version: 1,
        owner_key: `ok-${i}`,
        created_at: i,
        updated_at: i,
      } as any);
    for (let i = 0; i < PAGES; i++) await page(owner, i, `/w/p${i}/index.html`);
    await page(other, 0, "/w/p0/index.html");
    return owner;
  });
  return { t, owner, api_token: presentToken("tok_owner", "dev1") };
}

describe("listFromCLI", () => {
  test("the bare list is the newest pages, bounded, and says it is truncated", async () => {
    const { t, api_token } = await setup();
    const res: any = await t.query(api.artifacts.listFromCLI, { api_token });
    expect(res.artifacts.length).toBe(200);
    expect(res.truncated).toBe(true);
    expect(res.artifacts[0].slug).toBe(`slug-a-${PAGES - 1}`);
  });

  test("a target resolves on the server, even a page past the list's bound", async () => {
    const { t, api_token } = await setup();
    const bySlug: any = await t.query(api.artifacts.listFromCLI, { api_token, target: "slug-a-0" });
    expect(bySlug.artifacts.map((r: any) => r.slug)).toEqual(["slug-a-0"]);

    const byPath: any = await t.query(api.artifacts.listFromCLI, { api_token, target: "p1/index.html", path: "/w/p1/index.html" });
    expect(byPath.artifacts.map((r: any) => r.slug)).toEqual(["slug-a-1"]);

    const bySuffix: any = await t.query(api.artifacts.listFromCLI, { api_token, target: "p2/index.html" });
    expect(bySuffix.artifacts.map((r: any) => r.slug)).toEqual(["slug-a-2"]);

    // Another user's page never resolves, by slug or by path.
    const foreign: any = await t.query(api.artifacts.listFromCLI, { api_token, target: "slug-o-0" });
    expect(foreign.artifacts).toEqual([]);

    // An ambiguous suffix returns every match so the CLI can name them.
    const many: any = await t.query(api.artifacts.listFromCLI, { api_token, target: "index.html" });
    expect(many.artifacts.length).toBe(PAGES);
  });
});
