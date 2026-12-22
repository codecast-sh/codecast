// The batch intake for GitHub App deliveries: the mutation alone, and behind
// the real service from infra/convex-host/github-intake.
import { afterAll, afterEach, beforeAll, describe, expect, jest, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convexTest } from "convex-test";
import schema from "./schema";
import { api, internal } from "./_generated/api";
import { hmacSha256Hex } from "./lib/hmac";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(60_000);

const SECRET = "app-secret";
const before = process.env.GITHUB_APP_WEBHOOK_SECRET;
beforeAll(() => { process.env.GITHUB_APP_WEBHOOK_SECRET = SECRET; });
afterAll(() => {
  if (before === undefined) delete process.env.GITHUB_APP_WEBHOOK_SECRET;
  else process.env.GITHUB_APP_WEBHOOK_SECRET = before;
});

const REPO = { full_name: "Acme/App", default_branch: "main" };
async function delivery(id: string, event_type: string, payload: Record<string, unknown> = {}, secret = SECRET) {
  const body = JSON.stringify({ repository: REPO, sender: { login: "ana" }, ...payload });
  return { delivery_id: id, event_type, signature: "sha256=" + (await hmacSha256Hex(secret, body)), body };
}
const checkRun = (id: string) => delivery(id, "check_run", { action: "completed", check_run: { id: 1, name: id, head_sha: "a".repeat(40) } });

function world() {
  const t = convexTest(schema, allModules);
  const rows = () => t.run(async (ctx) => ctx.db.query("github_webhook_events").collect());
  const jobs = () => t.run(async (ctx) => (await ctx.db.system.query("_scheduled_functions").collect()).map((j) => j.name));
  const store = (deliveries: Awaited<ReturnType<typeof delivery>>[]) => t.mutation(api.githubIntake.storeDeliveries, { deliveries });
  return { t, rows, jobs, store };
}

describe("storeDeliveries", () => {
  afterEach(() => { jest.useRealTimers(); });

  test("stores each delivery exactly as the webhook route's mutation does", async () => {
    // The jobs a store schedules stay pending, so both sides are read as they were left.
    jest.useFakeTimers();
    const batch = [
      await checkRun("c1"),
      await delivery("p1", "pull_request", { action: "labeled", pull_request: { number: 4 } }),
      await delivery("s1", "push", { ref: "refs/heads/main", commits: [] }),
    ];
    const batched = world();
    expect(await batched.store(batch)).toEqual(["stored", "stored", "stored"]);
    const single = world();
    for (const d of batch) {
      await single.t.mutation(internal.githubWebhooks.storeWebhookEvent, {
        delivery_id: d.delivery_id, event_type: d.event_type, action: JSON.parse(d.body).action, payload: d.body,
      });
    }
    const plain = (rows: any[]) => rows.map(({ _id, _creationTime, created_at, ...row }) => row);
    expect(plain(await batched.rows())).toEqual(plain(await single.rows()));
    expect((await batched.jobs()).sort()).toEqual((await single.jobs()).sort());
    expect((await batched.rows()).map((r) => r.delivery_id)).toEqual(["c1", "p1", "s1"]);
  });

  test("a delivery id is stored once, within a batch, across batches and after the route stored it", async () => {
    const w = world();
    const d = await checkRun("c1");
    expect(await w.store([d, d])).toEqual(["stored", "duplicate"]);
    expect(await w.store([d])).toEqual(["duplicate"]);
    const routed = await checkRun("c2");
    await w.t.mutation(internal.githubWebhooks.storeWebhookEvent, { delivery_id: "c2", event_type: "check_run", action: "completed", payload: routed.body });
    expect(await w.store([routed])).toEqual(["duplicate"]);
    expect(await w.rows()).toHaveLength(2);
  });

  test("a delivery with a wrong signature stores nothing, and the others in its batch are stored", async () => {
    const w = world();
    const good = await checkRun("good");
    expect(await w.store([
      await delivery("forged", "push", {}, "other-secret"),
      { ...(await checkRun("changed")), body: "{}" },
      { ...(await checkRun("unsigned")), signature: "" },
      good,
    ])).toEqual(["bad_signature", "bad_signature", "bad_signature", "stored"]);
    expect((await w.rows()).map((r) => r.delivery_id)).toEqual(["good"]);
  });

  test("with no secret configured the whole batch is refused", async () => {
    const w = world();
    const d = await checkRun("c1");
    delete process.env.GITHUB_APP_WEBHOOK_SECRET;
    try {
      await expect(w.store([d])).rejects.toThrow("not configured");
    } finally {
      process.env.GITHUB_APP_WEBHOOK_SECRET = SECRET;
    }
    expect(await w.rows()).toHaveLength(0);
  });

  test("an event the route ignores is ignored, and an installation event is left to the route", async () => {
    const w = world();
    expect(await w.store([
      await delivery("w1", "workflow_job", { action: "queued" }),
      await delivery("i1", "installation", { action: "deleted", installation: { id: 7 } }),
      await delivery("i2", "installation_repositories", { action: "added", installation: { id: 7 } }),
    ])).toEqual(["ignored", "refused", "refused"]);
    expect(await w.rows()).toHaveLength(0);
  });
});

test("storedBetween counts what either way in stored, inside the window", async () => {
  const w = world();
  await w.store([await checkRun("c1"), await checkRun("c2")]);
  const d = await checkRun("c3");
  await w.t.mutation(internal.githubWebhooks.storeWebhookEvent, { delivery_id: "c3", event_type: "check_run", action: "completed", payload: d.body });
  const now = Date.now();
  const count = (from: number, to: number) => w.t.query(internal.githubIntake.storedBetween, { from, to });
  expect(await count(now - 60_000, now + 60_000)).toBe(3);
  expect(await count(now - 60_000, now - 30_000)).toBe(0);
});

test("the service and this function agree: 60 deliveries go in over HTTP and come out stored once", async () => {
  const intakeModule: string = join(import.meta.dir, "../../../infra/convex-host/github-intake/intake.mjs");
  const { createIntake } = await import(intakeModule);
  const w = world();
  let calls = 0;
  const backend = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { path, args, format } = (await req.json()) as any;
      expect([new URL(req.url).pathname, path, format]).toEqual(["/api/mutation", "githubIntake:storeDeliveries", "json"]);
      calls++;
      return Response.json({ status: "success", value: await w.store(args.deliveries) });
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "intake-e2e-"));
  const intake = await createIntake({ dir, secret: SECRET, backend: `http://127.0.0.1:${backend.port}`, log: () => {} });
  await new Promise<void>((done) => intake.server.listen(0, "127.0.0.1", () => done()));
  try {
    const sent = await Promise.all(Array.from({ length: 60 }, (_, i) =>
      i % 20 ? checkRun(`c${i}`) : delivery(`p${i}`, "push", { ref: "refs/heads/dév", commits: [] })));
    // One is sent twice, as a redelivery is.
    await Promise.all([...sent, sent[1]].map(async (d) => {
      const res = await fetch(`http://127.0.0.1:${intake.server.address().port}/http/api/webhooks/github-app`, {
        method: "POST", body: d.body,
        headers: { "X-GitHub-Delivery": d.delivery_id, "X-GitHub-Event": d.event_type, "X-Hub-Signature-256": d.signature },
      });
      expect(res.status).toBe(200);
    }));
    for (let i = 0; i < 400 && intake.status().sent < 61; i++) await Bun.sleep(25);
    expect(intake.status()).toMatchObject({ sent: 61, failed: 0, spool_bytes: 0 });
    expect((await w.rows()).map((r) => r.delivery_id).sort()).toEqual(sent.map((d) => d.delivery_id).sort());
    expect(calls).toBeLessThan(12);
  } finally {
    await intake.stop();
    backend.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
