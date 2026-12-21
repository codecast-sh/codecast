// A person who opted out of telemetry (users.telemetry_opt_out) keeps no recording on the server: the manifest is
// refused at the ingest door, what the recording already left is cleared, and the chunk sign, which names a replay
// id and no person, answers with no upload URL for the recordings of people who opted out.
import { afterEach, describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import schema from "./schema";
import { allModules } from "./testModules.testkit";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const json = { "Content-Type": "application/json" };
const SHA = (c: string) => c.repeat(64);
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

async function setup() {
  process.env.R2_ENDPOINT = "https://acct.r2.cloudflarestorage.com";
  process.env.REPLAYS_R2_ACCESS_KEY_ID = "rk";
  process.env.REPLAYS_R2_SECRET_ACCESS_KEY = "rs";
  const t = convexTest(schema, allModules);
  const { quiet, loud } = await t.run(async (ctx) => ({
    quiet: await ctx.db.insert("users", { name: "Quin", email: "quin@acme.dev", telemetry_opt_out: true } as any),
    loud: await ctx.db.insert("users", { name: "Lou", email: "lou@acme.dev" } as any),
  }));
  const sourceOf = async (owner: Id<"users">) =>
    (await t.withIdentity({ subject: `${owner}|session` }).mutation(api.ingest.createSource, { workspace: "personal", name: "web", provider: "sdk" })).ingest_key as string;
  const deleted: string[] = [];
  globalThis.fetch = (async (url: any, init?: any) => {
    if (init?.method === "DELETE") deleted.push(new URL(String(url)).pathname);
    return new Response(null, { status: init?.method === "DELETE" ? 204 : 404 });
  }) as any;
  const sign = (key: string, body: Record<string, unknown>) =>
    t.fetch(`/cli/ingest/replay-sign/${key}`, { method: "POST", headers: json, body: JSON.stringify(body) });
  const chunk = (key: string, replay_id: string, seq = 0, sha = "e") => sign(key, { replay_id, seq, sha256: SHA(sha), size: 1000 });
  const manifest = (key: string, replay_id: string, user?: Id<"users">) =>
    t.fetch(`/cli/ingest/${key}`, {
      method: "POST",
      headers: json,
      body: JSON.stringify({ sdk: { name: "test", version: "1" }, items: [{ type: "replay", replay_id, started_at: Date.now(), url: "https://app.test/secret-page", ...(user ? { user: { id: String(user), email: "quin@acme.dev" } } : {}) }] }),
    });
  const rows = () => t.run(async (ctx) => await ctx.db.query("replays").collect());
  const scheduledDeletes = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("deleteChunks")));
  return { t, quiet, loud, sourceOf, sign, chunk, manifest, rows, deleted, scheduledDeletes };
}

describe("chunks that arrive with no manifest", () => {
  test("a person's own source signs a chunk for someone who did not opt out", async () => {
    const { loud, sourceOf, chunk, rows } = await setup();
    const out = await (await chunk(await sourceOf(loud), "r1")).json();
    expect(out.upload_url).toContain("X-Amz-Signature=");
    expect(await rows()).toHaveLength(1);
  });

  test("answers 200 with no upload URL and opens no row when the source is the person's who opted out", async () => {
    const { quiet, sourceOf, chunk, sign, rows } = await setup();
    const key = await sourceOf(quiet);
    const res = await chunk(key, "r1");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ upload_url: null });
    const style = await sign(key, { replay_id: "r1", sha256: SHA("c"), size: 500, kind: "style", href: "https://app.test/a.css" });
    expect(style.status).toBe(200);
    expect(await style.json()).toMatchObject({ upload_url: null });
    expect(await rows()).toEqual([]);
  });
});

describe("a dropped manifest", () => {
  test("leaves a stub that answers later chunks with no upload URL and keeps nothing of the recording", async () => {
    const { quiet, loud, sourceOf, manifest, chunk, sign, rows } = await setup();
    const key = await sourceOf(loud);
    expect((await manifest(key, "r1", quiet)).status).toBe(202);
    const stub = await rows();
    expect(stub).toHaveLength(1);
    expect(stub[0]).toMatchObject({ external_id: "r1", workspace: "opted-out", chunk_keys: [] });
    expect(stub[0].opted_out_at).toBeGreaterThan(0);
    expect(stub[0].user).toBeUndefined();
    expect(stub[0].url).toBeUndefined();
    for (const seq of [0, 1]) {
      const res = await chunk(key, "r1", seq, "d");
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ upload_url: null });
    }
    expect((await sign(key, { replay_id: "r1", seq: 0, sha256: SHA("e"), size: 9, kind: "dom" })).status).toBe(200);
    expect(((await rows())[0] as any).dom_chunk_keys).toBeUndefined();
    expect((await rows())[0].chunk_keys).toEqual([]);
    // The recording another person on the same source keeps is untouched.
    const other = await (await chunk(key, "r2")).json();
    expect(other.upload_url).toContain("X-Amz-Signature=");
  });

  test("the stub is no recording to anyone: no list, and no tally", async () => {
    const { t, quiet, loud, sourceOf, manifest } = await setup();
    const key = await sourceOf(loud);
    await manifest(key, "r1", quiet);
    const sourceId = await t.run(async (ctx) => (await ctx.db.query("event_sources").first())!._id);
    const as = t.withIdentity({ subject: `${loud}|session` });
    expect(await as.query(api.replays.list, { workspace: "personal" } as any)).toEqual([]);
    expect((await t.query(internal.replayTallies.rebuildPage, { source_id: sourceId, cursor: null })).sums).toEqual([]);
  });

  test("clears what the recording already left: the row, its cached timeline and its chunks in the bucket", async () => {
    const { t, quiet, loud, sourceOf, manifest, chunk, rows, scheduledDeletes } = await setup();
    const key = await sourceOf(loud);
    const first = await (await chunk(key, "r1", 0, "a")).json();
    const second = await (await chunk(key, "r1", 1, "b")).json();
    await t.run(async (ctx) => {
      const row = (await ctx.db.query("replays").first())!;
      await ctx.db.patch(row._id, { user: { id: String(quiet), email: "quin@acme.dev" }, url: "https://app.test/secret-page", timeline_at: 1 });
      await ctx.db.insert("replay_timelines", { replay_id: row._id, timeline_md: "Quin clicked Pay", updated_at: 1 });
    });
    await manifest(key, "r1", quiet);
    const [row] = await rows();
    expect(await rows()).toHaveLength(1);
    expect(row).toMatchObject({ external_id: "r1", workspace: "opted-out", chunk_keys: [] });
    expect(row.user).toBeUndefined();
    expect(row.url).toBeUndefined();
    expect(row.timeline_at).toBeUndefined();
    expect((await t.run(async (ctx) => await ctx.db.query("replay_timelines").collect())).map((r) => r.timeline_md)).toEqual([""]);
    const jobs = await scheduledDeletes();
    expect(jobs.length).toBeGreaterThan(0);
    expect((jobs[0].args[0] as any).keys.sort()).toEqual([first.key, second.key].sort());
    // A later chunk of the same recording signs nothing.
    expect(await (await chunk(key, "r1", 2, "c")).json()).toMatchObject({ upload_url: null });
  });

  test("the delete job removes the chunks from the bucket, and a refused delete is tried again", async () => {
    const { t, deleted } = await setup();
    await t.action(internal.replays.deleteChunks, { keys: ["replays/s/r1/000000-aaa", "replays/s/r1/000001-bbb"], attempt: 0 });
    // A sweep another test scheduled may run meanwhile, so only this test's keys are looked at.
    const mine = deleted.filter((p) => p.includes("replays/s/r1/"));
    expect(mine).toEqual(["/codecast-replays/replays/s/r1/000000-aaa", "/codecast-replays/replays/s/r1/000001-bbb"]);
    globalThis.fetch = (async () => new Response(null, { status: 500 })) as any;
    await t.action(internal.replays.deleteChunks, { keys: ["replays/s/r1/000002-ccc"], attempt: 0 });
    const retry = (await t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).filter((f) => f.name.includes("deleteChunks")))).at(-1)!;
    expect((retry.args[0] as any).attempt).toBe(1);
  });

  test("a manifest with no person, or a person who did not opt out, still makes a recording", async () => {
    const { loud, sourceOf, manifest, rows } = await setup();
    const key = await sourceOf(loud);
    await manifest(key, "r1");
    await manifest(key, "r2", loud);
    expect((await rows()).map((r) => r.external_id).sort()).toEqual(["r1", "r2"]);
    expect((await rows()).every((r) => r.opted_out_at === undefined)).toBe(true);
  });
});
