// `cast doc ls -t charter`: a rare type is read through its own index. Read off
// the account's whole shelf it passed the 100 MB one query may read.
import { expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { list } from "./docs";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const TOKEN = "d".repeat(64);

async function setup() {
  const t = convexTest(schema, allModules);
  await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", { name: "Alex" } as any);
    const other = await ctx.db.insert("users", { name: "Sam" } as any);
    await ctx.db.insert("api_tokens", { user_id: user, token_hash: await hashToken(TOKEN), name: "cli", created_at: 1, last_used_at: 1 } as any);
    const doc = (title: string, doc_type: string, updated_at: number, extra = {}) =>
      ctx.db.insert("docs", { user_id: user, title, doc_type, content: "body", source: "human", created_at: 1, updated_at, ...extra } as any);
    await doc("old charter", "charter", 1);
    await doc("new charter", "charter", 3);
    await doc("archived charter", "charter", 4, { archived_at: 5 });
    await doc("their charter", "charter", 6, { user_id: other });
    for (let i = 0; i < 20; i++) await doc(`note ${i}`, "note", 10 + i);
  });
  return t;
}

test("a type's list holds the caller's docs of that type, newest first, up to the limit", async () => {
  const t = await setup();
  const titles = async (args: object) => (await t.query(api.docs.list, { api_token: TOKEN, ...args } as any)).map((d: any) => d.title);
  expect(await titles({ doc_type: "charter" })).toEqual(["new charter", "old charter"]);
  expect(await titles({ doc_type: "charter", limit: 1 })).toEqual(["new charter"]);
  expect(await titles({ limit: 2 })).toEqual(["note 19", "note 18"]);
});

test("listing a type reads no doc of another type", async () => {
  const t = await setup();
  const read: string[] = [];
  await t.run(async (ctx) => {
    const db = new Proxy(ctx.db, {
      get: (target: any, key) => key !== "query" ? (typeof target[key] === "function" ? target[key].bind(target) : target[key]) : (table: string) => {
        const q = target.query(table);
        if (table !== "docs") return q;
        return { withIndex: (name: string, range: any) => ({ order: (dir: "asc" | "desc") => (async function* () {
          for await (const d of q.withIndex(name, range).order(dir)) { read.push(d.doc_type); yield d; }
        })() }) };
      },
    });
    await (list as any)._handler({ ...ctx, db }, { api_token: TOKEN, doc_type: "charter" });
  });
  expect(read).toEqual(["charter", "charter", "charter"]);
});
