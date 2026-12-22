// The merge review of #628, on the moments a purge removes: a body uploaded for a moment that is already gone. The case fails without its fix.
import { afterEach, describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { setup } from "./moments.testkit";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const jobs = (t: Awaited<ReturnType<typeof setup>>["t"], name: string) => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes(name)));

describe("a moment purged while its extraction uploads", () => {
  test("the body it uploaded is deleted from the bucket, on a source that keeps its bodies too", async () => {
    const { t, scope, post, due, claim, complete } = await setup();
    const env = { R2_ENDPOINT: "https://acct.r2.test", REPLAYS_R2_ACCESS_KEY_ID: "k", REPLAYS_R2_SECRET_ACCESS_KEY: "s" } as const;
    const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    const stubbed = globalThis.fetch;
    const puts: string[] = [];
    const deletes: string[] = [];
    const keyOf = (url: unknown) => new URL(String(url)).pathname.split("/").slice(2).join("/");
    globalThis.fetch = (async (url: unknown, init: any) => {
      if (!String(url).startsWith(env.R2_ENDPOINT)) return stubbed(url as any, init);
      if (init?.method === "PUT") {
        puts.push(keyOf(url));
        // The person's opt-out removes the moment (lib/optOutMoments) while the body is on its way up.
        await t.run(async (ctx) => { for (const m of await ctx.db.query("moments").collect()) await ctx.db.delete(m._id); });
      }
      if (init?.method === "DELETE") deletes.push(keyOf(url));
      return new Response(null, { status: init?.method === "HEAD" ? 404 : init?.method === "DELETE" ? 204 : 200 });
    }) as unknown as typeof fetch;
    try {
      await t.mutation(api.moments.publish, { ...scope, source: "app", device_id: "host-1", root: "/repo", extractors: [{ kind: "conversation", path: ".codecast/moments/conversation.ts", version: "b".repeat(40), quiet_ms: 0, timeout_ms: 30_000 }], judges: [] });
      await t.mutation(api.ingest.updateSource, { ...scope, source: "app", config: { moment_storage: "codecast", moment_retention: "keep" } });
      await post([{ type: "moment", kind: "conversation", subject: "t_gone", at: Date.now() }]);
      await due();
      const [c] = await claim();
      await complete(c.moment, "t_gone");
      expect(puts).toHaveLength(1);
      expect(await t.run(async (ctx) => await ctx.db.query("moments").collect())).toEqual([]);
      const queued = (await jobs(t, "deleteChunks")).flatMap((j) => (j.args[0] as any).keys as string[]);
      expect(queued).toEqual(puts);
      // convex-test runs the queued job on its own timer, so the test waits for it rather than running it a second time.
      for (let i = 0; i < 1000 && (await jobs(t, "deleteChunks")).some((j) => j.state.kind === "pending" || j.state.kind === "inProgress"); i++) await new Promise((r) => setTimeout(r, 5));
      expect(deletes).toEqual(puts);
    } finally {
      globalThis.fetch = stubbed;
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }, 60_000);
});
