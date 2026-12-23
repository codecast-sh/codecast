// The intake against a stand-in backend: `node --test intake.test.mjs`.
// Two tests run short here and long by hand before a rollout. The short runs check
// that everything arrives; only the long ones judge speed, on a machine picked for it:
//   LOAD_SECONDS=60 OUTAGE_SECONDS=600 node --test intake.test.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SAFE_LATE, createIntake } from "./intake.mjs";
import { SECRET, StandInBackend, deliver, sign, until, withRoute, withoutRoute } from "./standin.testkit.mjs";

const LOAD_SECONDS = Number(process.env.LOAD_SECONDS ?? 8);
const OUTAGE_SECONDS = Number(process.env.OUTAGE_SECONDS ?? 6);
const BY_HAND = Boolean(process.env.LOAD_SECONDS || process.env.OUTAGE_SECONDS);

let dir, backend, cleanups;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "intake-"));
  backend = new StandInBackend();
  await backend.up();
  cleanups = [() => backend.down(), () => fs.rm(dir, { recursive: true, force: true })];
});
afterEach(async () => { for (const clean of cleanups.reverse()) await clean(); });

const files = async (sub) => (await fs.readdir(path.join(dir, sub)).catch(() => [])).sort();
const range = (n, prefix = "d") => Array.from({ length: n }, (_, i) => `${prefix}-${i}`);

async function start(options = {}) {
  const lines = [];
  const intake = await createIntake({ dir, secret: SECRET, backend: backend.url, log: (l) => lines.push(l), lingerMs: { ci: 50, main: 10 }, ...options });
  await new Promise((done) => intake.server.listen(0, "127.0.0.1", done));
  let stopped;
  const stop = () => (stopped ??= intake.stop());
  cleanups.push(stop);
  return { ...intake, stop, lines, port: intake.server.address().port };
}

/** The service as it runs in production, so it can be killed. */
async function startProcess(env = {}) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./intake.mjs", import.meta.url))], {
    env: { PATH: process.env.PATH, SPOOL_DIR: dir, GITHUB_APP_WEBHOOK_SECRET: SECRET, BACKEND_URL: backend.url, PORT: "0", HOST: "127.0.0.1", ...env },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const exited = new Promise((done) => child.on("exit", done));
  const kill = (signal = "SIGKILL") => { child.kill(signal); return exited; };
  cleanups.push(() => kill());
  return { child, kill, exited, output: () => output, port: async () => {
    await until(() => /port (\d+)/.test(output), `the service listens: ${output}`);
    return Number(output.match(/port (\d+)/)[1]);
  } };
}

test("a delivery is on disk when GitHub gets its 200, and off it once the backend has it", async () => {
  await backend.down();
  const intake = await start();
  const body = JSON.stringify({ action: "opened", text: "naïve 🚀\nsecond line" });
  assert.equal((await deliver(intake.port, "a", { event: "pull_request", body })).status, 200);
  const [name] = await files("queue");
  assert.match(name, /^main-/);
  assert.ok((await fs.readFile(path.join(dir, "queue", name), "utf8")).endsWith(body));
  let seen;
  backend.handle = (deliveries, fn) => { seen = { deliveries, fn }; };
  await backend.up();
  await until(() => backend.stored.has("a"), "the backend has it");
  assert.equal(seen.fn, "githubIntake:storeDeliveries");
  assert.deepEqual(seen.deliveries, [{ delivery_id: "a", event_type: "pull_request", signature: sign(body), body }]);
  await until(async () => (await files("queue")).length === 0 && intake.status().spool_bytes === 0, "the file is gone and its bytes are given back");
});

test("whatever it does not take, it drops the connection on and keeps nothing", async () => {
  const intake = await start({ maxBody: 1000 });
  const body = "{}";
  const cases = {
    "forged signature": { signature: sign(body, "other-secret"), body },
    "short signature": { signature: "sha256=00", body },
    "changed body": { signature: sign(body), body: '{"x":1}' },
    "no signature": { headers: { "X-Hub-Signature-256": "" } },
    "no delivery id": { headers: { "X-GitHub-Delivery": "" } },
    "no event": { headers: { "X-GitHub-Event": "" } },
    "too big": { body: JSON.stringify("x".repeat(2000)) },
    "installation": { event: "installation" },
    "installation_repositories": { event: "installation_repositories" },
  };
  for (const [name, request] of Object.entries(cases)) assert.equal((await deliver(intake.port, name, request)).status, 0, name);
  assert.equal(intake.status().declined, Object.keys(cases).length);
  assert.deepEqual(await files("queue"), []);
  assert.equal(backend.calls, 0);
});

test("a sender that hangs up mid-body does not take the service down", async () => {
  const intake = await start();
  await new Promise((done) => {
    const req = http.request({ port: intake.port, host: "127.0.0.1", method: "POST", headers: { "Content-Length": 5000, "X-GitHub-Delivery": "a", "X-GitHub-Event": "push", "X-Hub-Signature-256": "sha256=00" } });
    req.on("error", done);
    req.write("half", () => setTimeout(() => req.destroy(new Error("hang up")), 50));
  });
  await until(() => intake.status().declined === 1, "it notices");
  assert.equal((await deliver(intake.port, "b")).status, 200);
});

test("the route goes into the live Caddyfile as it is, whatever else was changed there", async () => {
  const live = withoutRoute(await fs.readFile(new URL("../Caddyfile", import.meta.url), "utf8"));
  // A path added on the host and in no file here, as /calls/scribe was on 2026-12-22.
  const changed = live.replace(" /cli/*\n", " /cli/* /added/on-the-host\n") + "\nother.example {\n\trespond 204\n}\n";
  const file = path.join(dir, "Caddyfile");
  for (const config of [live, changed]) {
    await fs.writeFile(file, config);
    const routed = withRoute(file);
    assert.ok(routed.indexOf("handle @github_app_deliveries") < routed.indexOf("@http_actions path"));
    assert.equal(withoutRoute(routed), config);
    // Adding it twice changes nothing.
    await fs.writeFile(file, routed);
    assert.equal(withRoute(file), routed);
  }
  assert.ok(changed.includes("/added/on-the-host"));
  await fs.writeFile(file, live.replace("@http_actions path", "@renamed path"));
  assert.throws(() => withRoute(file), /no single @http_actions line/);
});

test("without a secret it does not start", async () => {
  await assert.rejects(createIntake({ dir, secret: "", backend: backend.url }), /GITHUB_APP_WEBHOOK_SECRET/);
});

test("a full backlog, or a disk that fails, declines", async () => {
  await backend.down();
  const intake = await start({ maxSpoolBytes: 100 });
  assert.equal((await deliver(intake.port, "a")).status, 200);
  assert.equal((await deliver(intake.port, "b")).status, 0);
  await fs.rm(path.join(dir, "queue"), { recursive: true });
  const broken = await start({ dir: path.join(dir, "other") });
  await fs.rm(path.join(dir, "other", "queue"), { recursive: true });
  assert.equal((await deliver(broken.port, "c")).status, 0);
});

test("a write slower than its deadline is declined, and still reaches the backend", async () => {
  const intake = await start({ writeTimeoutMs: 0 });
  const statuses = [];
  for (const id of range(20)) statuses.push((await deliver(intake.port, id)).status);
  assert.ok(statuses.includes(0));
  await until(() => backend.stored.size === 20, "all arrive");
  assert.equal(intake.status().failed, 0);
});

test("killed between accepting and forwarding: every accepted delivery arrives once, in order", async () => {
  await backend.down();
  const first = await startProcess();
  const port = await first.port();
  const accepted = [];
  let sending = true;
  // Six senders, so the kill lands while deliveries are being written.
  const senders = Array.from({ length: 6 }, async (_, s) => {
    for (let i = 0; sending; i++) if ((await deliver(port, `${s}-${i}`)).status === 200) accepted.push(`${s}-${i}`); else return;
  });
  await until(() => accepted.length >= 120, "120 are accepted");
  await first.kill();
  sending = false;
  await Promise.all(senders);
  assert.ok((await files("queue")).length >= accepted.length);

  await backend.up();
  await startProcess();
  await until(() => accepted.every((id) => backend.stored.has(id)), "all accepted deliveries arrive");
  assert.equal(new Set(backend.order).size, backend.order.length);
  for (let s = 0; s < 6; s++) {
    const mine = backend.order.filter((id) => id.startsWith(`${s}-`)).map((id) => Number(id.split("-")[1]));
    assert.deepEqual(mine, [...mine].sort((a, b) => a - b));
  }
  await until(async () => (await files("queue")).length === 0, "the disk is empty");
});

test("killed after the backend committed but before it heard: sent again, dropped as duplicates", async () => {
  let committed = 0;
  backend.handle = (deliveries) => { committed += backend.store(deliveries).length; return new Promise(() => {}); };
  const first = await startProcess();
  const port = await first.port();
  for (const id of range(20)) assert.equal((await deliver(port, id)).status, 200);
  await until(() => committed > 0, "a batch is committed");
  await first.kill();
  backend.handle = null;
  await startProcess();
  await until(async () => backend.stored.size === 20 && (await files("queue")).length === 0, "all arrive");
  assert.equal(backend.order.length, 20);
});

test("a stop sends nothing astray and exits at once", async () => {
  backend.handle = () => new Promise(() => {});
  const service = await startProcess();
  const port = await service.port();
  for (const id of range(5)) await deliver(port, id);
  await until(() => backend.calls > 0, "a batch is on its way");
  const started = Date.now();
  assert.equal(await service.kill("SIGTERM"), 0);
  assert.ok(Date.now() - started < 3000);
  assert.equal((await files("queue")).length, 5);
});

test(`a backend down for ${OUTAGE_SECONDS} s: GitHub still gets fast answers, nothing is lost, pushes come through first`, async () => {
  const intake = await start({ lingerMs: { ci: 1000, main: 100 }, ...(BY_HAND ? {} : { writeTimeoutMs: 60_000 }) });
  await backend.down();
  // The Dec 22 rate for a real run; a short run packs in more to have a backlog.
  const perSecond = Number(process.env.OUTAGE_RATE ?? (OUTAGE_SECONDS >= 60 ? 20 : 100));
  const isPush = (i) => i % 25 === 0;
  const accepted = [];
  const declined = [];
  let slowest = 0;
  const pending = [];
  const began = Date.now();
  for (let i = 0; i < OUTAGE_SECONDS * perSecond; i++) {
    const at = began + (i * 1000) / perSecond;
    if (at > Date.now()) await new Promise((done) => setTimeout(done, at - Date.now()));
    const id = `o-${i}`;
    pending.push(deliver(intake.port, id, { event: isPush(i) ? "push" : "check_run", body: JSON.stringify({ id, pad: "x".repeat(8000) }) }).then((r) => {
      if (r.status !== 200) return declined.push(`${id} after ${r.ms.toFixed(0)} ms: ${r.status}`);
      accepted.push(id);
      slowest = Math.max(slowest, r.ms);
    }));
  }
  await Promise.all(pending);
  // First what must never happen: an accepted delivery that is not on disk, or never arrives.
  const onDisk = new Set(await Promise.all((await files("queue")).map(async (name) => JSON.parse((await fs.readFile(path.join(dir, "queue", name), "utf8")).split("\n", 1)[0]).id)));
  const log = () => `declined: ${declined.join("; ") || "none"}\nlog:\n${intake.lines.join("\n")}`;
  assert.deepEqual(accepted.filter((id) => !onDisk.has(id)), [], `accepted, not on disk\n${log()}`);
  assert.equal(backend.stored.size, 0);
  backend.delayMs = 300;
  await backend.up();
  const up = Date.now();
  await until(() => accepted.every((id) => backend.stored.has(id)), `every accepted delivery arrives\n${log()}`, 300_000);
  const late = (id) => backend.stored.get(id) - up;
  const pushes = Math.max(...accepted.filter((id) => isPush(Number(id.slice(2)))).map(late));
  const all = Math.max(...accepted.map(late));
  console.log(`# outage ${OUTAGE_SECONDS}s: ${accepted.length} accepted, all on disk, all arrived; ${declined.length} declined; ${onDisk.size} files; slowest answer ${slowest.toFixed(0)} ms, pushes in by ${pushes} ms, all by ${all} ms, ${backend.maxInFlight} slots`);
  assert.equal(new Set(backend.order).size, backend.order.length);
  assert.ok(backend.maxInFlight <= 2);
  assert.ok(pushes < all);
  assert.equal(intake.status().failed, 0);
  // A starved machine can miss the 2 s write deadline now and then (2 of 12,000 at load 30).
  // Those are declined, so Caddy uses the backend's route, and they are sent from the disk as well.
  assert.ok(declined.length <= (OUTAGE_SECONDS * perSecond) / 100, log());
  if (BY_HAND) assert.ok(slowest < 2500, `slowest answer ${slowest} ms`);
});

test(`40 deliveries a second for ${LOAD_SECONDS} s`, async () => {
  const service = await startProcess();
  const port = await service.port();
  backend.delayMs = 600; // A batch on a busy backend.
  const sent = new Map();
  const answers = [];
  const pending = [];
  const began = Date.now();
  for (let i = 0; i < LOAD_SECONDS * 40; i++) {
    const at = began + i * 25;
    if (at > Date.now()) await new Promise((done) => setTimeout(done, at - Date.now()));
    const id = `l-${i}`;
    sent.set(id, { at: Date.now(), main: i % 25 === 0 });
    pending.push(deliver(port, id, { event: i % 25 ? "check_run" : "pull_request", body: JSON.stringify({ id, pad: "x".repeat(16_000) }) }).then((r) => {
      if (r.status === 200) answers.push(r.ms);
    }));
  }
  await Promise.all(pending);
  // As in the outage test: a starved machine may decline a few, and all arrive even so.
  if (BY_HAND) assert.ok(answers.length >= sent.size * 0.99, `${sent.size - answers.length} declined: ${service.output()}`);
  await until(() => backend.stored.size === sent.size, "all arrive", 30_000);
  const at = (list, q) => [...list].sort((a, b) => a - b)[Math.min(list.length - 1, Math.floor(list.length * q))];
  const delays = (main) => [...sent].filter(([, s]) => s.main === main).map(([id, s]) => backend.stored.get(id) - s.at);
  console.log(`# load: ${sent.size} sent, answers p50 ${at(answers, 0.5).toFixed(1)} p99 ${at(answers, 0.99).toFixed(1)} max ${at(answers, 1).toFixed(1)} ms; in the backend after p50 ${at(delays(false), 0.5)} max ${at(delays(false), 1)} ms (CI), max ${at(delays(true), 1)} ms (pull requests); ${backend.calls} calls, largest ${backend.largest}, ${backend.maxInFlight} slots`);
  if (BY_HAND) assert.ok(at(answers, 0.99) < 1000);
  if (BY_HAND) assert.ok(at(delays(true), 1) < 4000);
  assert.ok(backend.maxInFlight <= 2);
  assert.ok(backend.calls < sent.size / 5);
  assert.equal(backend.order.length, sent.size);
});

test("a batch stays inside its count and byte limits, and one big delivery still travels", async () => {
  await backend.down();
  const intake = await start({ batchCount: 10, batchBytes: 5000 });
  for (const id of range(25)) await deliver(intake.port, id);
  await deliver(intake.port, "big", { body: JSON.stringify("x".repeat(9000)) });
  for (const id of range(4, "mid")) await deliver(intake.port, id, { body: JSON.stringify("x".repeat(2000)) });
  const batches = [];
  backend.handle = (deliveries) => { batches.push({ n: deliveries.length, bytes: deliveries.reduce((sum, d) => sum + d.body.length, 0) }); };
  await backend.up();
  await until(() => backend.stored.size === 30, "all arrive");
  for (const b of batches) assert.ok(b.n <= 10 && (b.n === 1 || b.bytes <= 5000), JSON.stringify(b));
  assert.ok(batches.some((b) => b.bytes > 5000));
});

test("one delivery the backend cannot store is set aside, the rest go through, and it is tried again later", async () => {
  await backend.down();
  const intake = await start();
  for (const id of range(30)) await deliver(intake.port, id, { event: "push" });
  const failing = (deliveries) => (deliveries.some((d) => d.delivery_id === "d-13") ? [200, { status: "error", errorMessage: "boom" }] : undefined);
  backend.handle = failing;
  await backend.up();
  await until(() => backend.stored.size === 29, "the others arrive");
  await until(async () => (await files("failed")).length === 1, "it is set aside");
  assert.equal(intake.status().main.stalled, false);
  backend.handle = null;
  await intake.requeueFailed();
  await until(() => backend.stored.has("d-13"), "it arrives");
});

test("many deliveries that each fail on their own, fresh or retried, never block the ones behind them", async () => {
  await backend.down();
  const intake = await start({ maxBackoffMs: 20 });
  const bad = range(5, "bad");
  for (const id of [...bad, ...range(5)]) await deliver(intake.port, id, { event: "push" });
  backend.handle = (deliveries) => (deliveries.some((d) => d.delivery_id.startsWith("bad")) ? [200, { status: "error", errorMessage: "boom" }] : undefined);
  await backend.up();
  await until(async () => backend.stored.size === 5 && (await files("failed")).length === 5, "the good arrive, the bad are set aside");
  await intake.requeueFailed();
  for (const id of range(5, "late")) assert.equal((await deliver(intake.port, id, { event: "push" })).status, 200);
  await until(async () => backend.stored.size === 10 && (await files("failed")).length === 5, "the same after a retry");
  assert.equal(intake.status().main.stalled, false);
});

test("a delivery whose signature the backend rejects is kept, not deleted", async () => {
  backend.handle = (deliveries) => [200, { status: "success", value: deliveries.map(() => "bad_signature") }];
  const intake = await start();
  await deliver(intake.port, "a");
  await until(async () => (await files("failed")).length === 1, "it is set aside");
  assert.deepEqual(await files("queue"), []);
});

test("secret rotated, this service still on the old one: it declines, so Caddy uses the backend's route", async () => {
  backend.secret = "new";
  const intake = await start();
  const body = "{}";
  assert.equal((await deliver(intake.port, "a", { body, signature: sign(body, "new") })).status, 0);
  assert.deepEqual([await files("queue"), await files("failed")], [[], []]);
});

test("secret rotated, the backend still on the old one: accepted deliveries wait, and a restart sends them once it is corrected", async () => {
  backend.secret = "old";
  const first = await start();
  for (const id of range(5)) assert.equal((await deliver(first.port, id, { event: "push" })).status, 200);
  await until(async () => (await files("failed")).length === 5, "they are set aside");
  assert.equal(backend.stored.size, 0);
  await first.stop();
  backend.secret = SECRET;
  await start();
  await until(async () => backend.stored.size === 5 && (await files("queue")).length === 0, "they arrive");
  assert.deepEqual(await files("failed"), []);
});

test("a set-aside delivery that would replace newer state stays set aside; the rest are sent late", async () => {
  backend.secret = "old";
  const first = await start();
  const send = (port, id, event, action, extra) => deliver(port, id, { event, body: JSON.stringify({ action, id, ...extra }) });
  await send(first.port, "in-progress", "check_run", "created");
  await send(first.port, "moved", "pull_request", "synchronize");
  await send(first.port, "closed", "pull_request", "closed", { pull_request: { merged: false } });
  await send(first.port, "merged", "pull_request", "closed", { pull_request: { merged: true } });
  await send(first.port, "opened", "pull_request", "opened");
  await send(first.port, "pushed", "push");
  await until(async () => (await files("failed")).length === 6, "they are set aside");
  await first.stop();
  backend.secret = SECRET;
  await backend.store([{ delivery_id: "completed", body: "{}", signature: sign("{}") }]);
  const second = await start();
  await until(() => ["merged", "opened", "pushed"].every((id) => backend.stored.has(id)), "the safe ones arrive");
  await second.requeueFailed();
  await until(async () => (await files("queue")).length === 0, "the queue is clear");
  assert.deepEqual(backend.order, ["completed", "merged", "opened", "pushed"]);
  assert.equal((await files("failed")).length, 3);
});

test("set-aside deliveries count toward the disk limit, after a restart too", async () => {
  backend.secret = "old";
  const send = (port, id) => deliver(port, id, { body: "x".repeat(8000) });
  const size = async () => (await Promise.all((await files("failed")).map((name) => fs.stat(path.join(dir, "failed", name))))).reduce((sum, f) => sum + f.size, 0);
  const first = await start({ maxSpoolBytes: 50_000 });
  let taken = 0;
  for (const id of range(20)) if ((await send(first.port, id)).status === 200) taken++;
  assert.ok(taken >= 6 && taken <= 7, `${taken} taken`);
  await until(async () => (await files("failed")).length === taken, "they are set aside");
  assert.equal(first.status().spool_bytes, await size());
  await first.stop();
  const second = await start({ maxSpoolBytes: 50_000 });
  assert.equal(second.status().spool_bytes, await size());
  assert.equal((await send(second.port, "more")).status, 0);
  // A retry moves a file and adds nothing; once it is sent, the room is back.
  await second.stop();
  for (const name of await files("failed")) await fs.rm(path.join(dir, "failed", name));
  const third = await start({ maxSpoolBytes: 50_000 });
  assert.equal((await deliver(third.port, "push", { event: "push" })).status, 200);
  await until(async () => (await files("failed")).length === 1, "it is set aside");
  backend.secret = SECRET;
  await third.requeueFailed();
  await until(() => backend.stored.has("push") && third.status().spool_bytes === 0, "it is sent and no longer counted");
});

test("the kinds sent late are the ones the redelivery script sends", async () => {
  const script = await fs.readFile(new URL("../../../packages/convex/convex/githubMissedDeliveries.ts", import.meta.url), "utf8");
  const list = script.match(/const SAFE_LATE = new Set\(\[([^\]]+)\]\)/)[1];
  assert.deepEqual([...list.matchAll(/"([^"]+)"/g)].map((m) => m[1]), [...SAFE_LATE]);
});

test("a backend that refuses everything: nothing is set aside, new deliveries go to its own route, and it recovers", async () => {
  backend.handle = () => [200, { status: "error", errorMessage: "Could not find public function" }];
  const intake = await start({ maxBackoffMs: 200 });
  // On a slow machine the lane stalls before all six are sent, and the rest are not taken.
  let taken = 0;
  for (const id of range(6)) if ((await deliver(intake.port, id)).status === 200) taken++;
  assert.ok(taken > 0);
  await until(() => intake.status().ci.stalled, "the lane stalls");
  assert.equal((await deliver(intake.port, "late")).status, 0);
  assert.deepEqual(await files("failed"), []);
  backend.handle = null;
  await until(() => backend.stored.size === taken && !intake.status().ci.stalled, "it recovers");
  assert.equal((await deliver(intake.port, "after")).status, 200);
  await until(() => backend.stored.has("after"), "it arrives");
});

test("a busy backend is retried, and a batch too slow for it shrinks", async () => {
  await backend.down();
  const intake = await start({ maxBackoffMs: 50 });
  for (const id of range(40)) await deliver(intake.port, id);
  backend.handle = (deliveries) => (deliveries.length > 10 ? [503, { code: "ExpiredInQueue", message: "busy" }] : undefined);
  await backend.up();
  await until(() => backend.stored.size === 40, "all arrive");
  assert.equal(intake.status().failed, 0);
  assert.deepEqual(backend.order, range(40));
});

test("a file it cannot read does not stop the ones behind it", async () => {
  await fs.mkdir(path.join(dir, "queue"), { recursive: true });
  await fs.writeFile(path.join(dir, "queue", "ci-00000000000001-000000000-7"), "garbage");
  await fs.writeFile(path.join(dir, "queue", "ci-00000000000002-000000000-7.tmp"), "half");
  const intake = await start();
  await deliver(intake.port, "a");
  await until(() => backend.stored.has("a"), "the good one arrives");
  assert.equal((await files("failed")).length, 1);
  await until(async () => (await files("queue")).length === 0, "the queue is clear");
});
