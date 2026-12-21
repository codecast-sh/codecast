// The daemon log upload reads the person's opt-out flag only when a batch holds something the server would keep.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { hashToken, presentToken } from "@platform/auth/convex";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { insertBatch } from "./daemonLogs";

describe("daemon logs: the users row", () => {
  async function counted(levels: string[]) {
    const t = convexTest(schema, allModules);
    const loud = await t.run(async (ctx) => await ctx.db.insert("users", { name: "Lou", email: "lou@acme.dev" } as any));
    await t.run(async (ctx) => {
      await ctx.db.insert("api_tokens", { user_id: loud, token_hash: await hashToken("loud_secret"), name: "mac", created_at: 1, last_used_at: 1 });
    });
    const reads: string[] = [];
    const out = await t.run(async (ctx) => {
      const db = new Proxy(ctx.db, {
        get(target: any, prop) {
          const fn = target[prop];
          if (prop === "get") return (id: any) => (reads.push(`get:${target.normalizeId("users", id) ? "users" : "other"}`), fn.call(target, id));
          if (prop === "query") return (table: string) => (reads.push(`query:${table}`), fn.call(target, table));
          return typeof fn === "function" ? fn.bind(target) : fn;
        },
      });
      return await (insertBatch as any)._handler({ ...ctx, db }, { api_token: presentToken("loud_secret"), logs: levels.map((level, i) => ({ level, message: `m${i}`, timestamp: i })) });
    });
    return { out, reads: reads.filter((r) => r.endsWith("users")) };
  }

  test("an info and debug batch does no users read and inserts nothing", async () => {
    const { out, reads } = await counted(["info", "debug", "info"]);
    expect(out).toEqual({ inserted: 0 });
    expect(reads).toEqual([]);
  });

  test("a batch with an error reads the row once and keeps the line", async () => {
    const { out, reads } = await counted(["info", "error"]);
    expect(out).toEqual({ inserted: 1 });
    expect(reads).toEqual(["get:users"]);
  });
});
