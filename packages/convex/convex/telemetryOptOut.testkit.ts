// Shared fixtures for the telemetry opt-out deletion tests (telemetryOptOut.purge.test.ts, telemetryOptOut.followups.test.ts):
// a backend with a person who will opt out and one who will not, a source each can post recordings and errors to, and
// a stand-in for the replays bucket that records what is deleted from it.
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

export const json = { "Content-Type": "application/json" };
export const SHA = (c: string) => c.repeat(64);

export function bucketEnv(): void {
  process.env.R2_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.REPLAYS_R2_ACCESS_KEY_ID = "rk";
  process.env.REPLAYS_R2_SECRET_ACCESS_KEY = "rs";
}

const made: Array<ReturnType<typeof convexTest>> = [];

/**
 * Lets every job an earlier test's backend still has due finish (a page schedules the next), so nothing of it lands in
 * the next test's bucket. Files that share one process (`bun test` over several of them) would otherwise see each
 * other's deletes. Each file's afterEach has put the real fetch back by now, so these jobs get a bucket that answers
 * and records nothing, and none of their deletes goes to the network.
 */
async function settleEarlier(): Promise<void> {
  globalThis.fetch = (async () => new Response(null, { status: 204 })) as unknown as typeof fetch;
  for (const t of made.splice(0)) {
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 5));
      await t.finishInProgressScheduledFunctions();
      const jobs = await t.run(async (ctx) => await ctx.db.system.query("_scheduled_functions").collect());
      if (!jobs.some((j) => j.state.kind === "inProgress" || (j.state.kind === "pending" && j.scheduledTime <= Date.now() + 5))) break;
    }
  }
}

/** `limits` makes the backend refuse what Convex refuses (16 MiB read in a transaction and the rest), for the tests of how much a page reads. */
export async function world(opts: { limits?: boolean } = {}) {
  await settleEarlier();
  bucketEnv();
  const t = opts.limits ? convexTest({ schema, modules: allModules, transactionLimits: true }) : convexTest(schema, allModules);
  made.push(t);
  // Neither person has opted out yet: what the server holds of them was kept while the setting was off.
  const { quiet, loud } = await t.run(async (ctx) => ({
    quiet: await ctx.db.insert("users", { name: "Quin", email: "Quin@acme.dev" } as any),
    loud: await ctx.db.insert("users", { name: "Lou", email: "lou@acme.dev" } as any),
  }));
  const as = (id: Id<"users">) => t.withIdentity({ subject: `${id}|session` });
  const sourceOf = async (owner: Id<"users">) => {
    const made = await as(owner).mutation(api.ingest.createSource, { workspace: "personal", name: "web", provider: "sdk" });
    return { key: made.ingest_key as string, id: (await t.run(async (ctx) => (await ctx.db.query("event_sources").collect()).find((s) => s.workspace === `user:${owner}`)!._id)) as Id<"event_sources"> };
  };
  const deleted: string[] = [];
  globalThis.fetch = (async (url: any, init?: any) => {
    if (init?.method === "DELETE") deleted.push(new URL(String(url)).pathname.replace("/codecast-replays/", ""));
    return new Response(null, { status: init?.method === "DELETE" ? 204 : 404 });
  }) as any;
  const sign = (key: string, body: Record<string, unknown>) => t.fetch(`/cli/ingest/replay-sign/${key}`, { method: "POST", headers: json, body: JSON.stringify(body) });
  const chunk = (key: string, replay_id: string, seq = 0, sha = "e", kind?: "dom") => sign(key, { replay_id, seq, sha256: SHA(sha), size: 1000, ...(kind ? { kind } : {}) });
  const manifest = (key: string, replay_id: string, user?: { id: Id<"users">; email?: string }) =>
    t.fetch(`/cli/ingest/${key}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ sdk: { name: "test", version: "1" }, items: [{ type: "replay", replay_id, started_at: Date.now(), url: "https://app.test/secret-page", ...(user ? { user: { id: String(user.id), email: user.email } } : {}) }] }),
    });
  const rows = () => t.run(async (ctx) => await ctx.db.query("replays").collect());
  const optOut = (id: Id<"users">, enabled = true) => as(id).mutation(api.users.setTelemetryOptOut, { enabled });
  /** The flag set on the row alone: the setter schedules a purge that convex-test runs on its own clock, and the tests drive the pages by hand. */
  const flag = (id: Id<"users">, on = true) => t.run(async (ctx) => await ctx.db.patch(id, { telemetry_opt_out: on || undefined }));
  const purgeJobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("purgeOptedOut")));
  const deleteJobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("deleteChunks")));
  /** Runs the purge a page at a time, as the scheduler would, until a page schedules no next one. Answers how many pages it took. */
  const drain = async (id: Id<"users">) => {
    let pages = 0;
    for (; pages < 200; ) {
      const before = (await purgeJobs()).length;
      await t.mutation(internal.ingest.purgeOptedOut, { user_id: id });
      pages++;
      if ((await purgeJobs()).length === before) return pages;
    }
    throw new Error("the purge never ended");
  };
  return { t, quiet, loud, as, sourceOf, deleted, sign, chunk, manifest, rows, optOut, flag, purgeJobs, deleteJobs, drain };
}

/** An error item the person's own browser sent. */
export const errorFor = (message: string, user: { id: Id<"users">; email?: string }) => ({ type: "error", message, at: Date.now(), user: { id: String(user.id), email: user.email } });

/** Distinct message words (the fingerprint normalizes digits away), so each item opens its own group. */
export const words = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix} ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26) % 26)}${String.fromCharCode(97 + Math.floor(i / 676))}`);
