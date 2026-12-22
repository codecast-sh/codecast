// The real Caddyfile.new over HTTPS, asked for convex.codecast.sh, in front of
// the real intake. Every test checks where a delivery ended up: in the
// backend's store through a batch, or at the backend's own webhook route. A
// status alone proves nothing, since Caddy answers a request no site matches
// with an empty 200.
//
// It needs Caddy 2.11.2 or newer, which CI does not have, and skips without
// it. Run it with the version the host runs:
//   CADDY_BIN=/path/to/caddy node --test caddy.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { createIntake } from "./intake.mjs";
import { SECRET, StandInBackend, sign, until } from "./standin.testkit.mjs";

const CADDY = process.env.CADDY_BIN ?? "caddy";
const HOST = "convex.codecast.sh";
const skip = spawnSync(CADDY, ["version"]).status === 0 ? false : "no caddy; set CADDY_BIN";

const backend = new StandInBackend();
let dir, site, intakePort, caddy;
let cleanups = [];

const listen = (server, port = 0) => new Promise((done, fail) => {
  server.once("error", fail);
  server.listen(port, "127.0.0.1", () => done(server.address().port));
});
async function freePort() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((done) => server.close(done));
  return port;
}

/** One HTTPS request for the real host name. */
function ask(id, { method = "POST", url = "/api/webhooks/github-app", event = "check_run", body = `{"action":"completed","pad":"${"x".repeat(200_000)}"}`, signature = sign(body) } = {}) {
  const started = performance.now();
  return new Promise((done, fail) => {
    const req = https.request({
      host: "127.0.0.1", port: site, servername: HOST, rejectUnauthorized: false, agent: false, method, path: url,
      headers: { Host: HOST, ...(method === "POST" ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-GitHub-Delivery": id, "X-GitHub-Event": event, "X-Hub-Signature-256": signature } : {}) },
    }, async (res) => {
      let text = "";
      for await (const chunk of res) text += chunk;
      done({ status: res.statusCode, text, ms: performance.now() - started, body, signature });
    });
    req.on("error", fail);
    req.end(method === "POST" ? body : undefined);
  });
}

const atRoute = (id) => backend.routed.filter((r) => r.id === id);
/** It reached the backend's own route once, whole, and nothing else has it. */
async function toRoute(id, options) {
  const answer = await ask(id, options);
  assert.equal(answer.text, "route", `${id}: ${answer.status} '${answer.text}'`);
  const [got, ...more] = atRoute(id);
  assert.equal(more.length, 0);
  assert.equal(got.url, "/http/api/webhooks/github-app");
  assert.equal(got.body, answer.body);
  assert.equal(got.signature, answer.signature);
  assert.ok(!backend.stored.has(id));
  return answer;
}
/** The intake answered, and the backend has it through a batch and not through its route. */
async function toStore(id, options) {
  const answer = await ask(id, options);
  assert.match(answer.text, /"queued":true/, `${id}: ${answer.status} '${answer.text}'`);
  await until(() => backend.stored.has(id), `${id} is in the backend's store`);
  assert.equal(atRoute(id).length, 0);
}

async function startIntake(options = {}) {
  const spool = await fs.mkdtemp(path.join(dir, "spool-"));
  const intake = await createIntake({ dir: spool, secret: SECRET, backend: backend.url, log: () => {}, lingerMs: { ci: 20, main: 20 }, ...options });
  cleanups.push(() => intake.stop());
  await listen(intake.server, intakePort);
}
async function startBroken(handler) {
  const server = http.createServer(handler);
  cleanups.push(() => { server.closeAllConnections(); return new Promise((done) => server.close(done)); });
  await listen(server, intakePort);
}

before(async () => {
  if (skip) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "caddy-"));
  await backend.up();
  const ports = { http: await freePort(), hop: await freePort() };
  [site, intakePort] = [await freePort(), await freePort()];
  // Everything else in the file stays as it is: only the certificate source (a
  // stock binary has no Cloudflare module) and the port numbers change.
  let config = await fs.readFile(process.env.CADDYFILE ?? new URL("./Caddyfile.new", import.meta.url), "utf8");
  const swap = (from, to) => { assert.ok(config.includes(from), `the Caddyfile has ${from}`); config = config.replaceAll(from, to); };
  swap("	acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}", `	local_certs\n	skip_install_trust\n	http_port ${ports.http}\n	https_port ${site}`);
  swap(":3210", `:${backend.port}`);
  swap(":3220", `:${intakePort}`);
  swap(":3221", `:${ports.hop}`);
  assert.ok(config.includes(`\n${HOST} {`));
  await fs.writeFile(path.join(dir, "Caddyfile"), config);
  caddy = spawn(CADDY, ["run", "--config", path.join(dir, "Caddyfile"), "--adapter", "caddyfile"], { stdio: "ignore", env: { HOME: dir, PATH: process.env.PATH } });
  await until(() => ask("warm-up", { url: "/cli/warm-up" }).then((r) => r.text === "route", () => false), "caddy answers");
});
afterEach(async () => {
  for (const clean of cleanups.reverse()) await clean();
  cleanups = [];
  if (!skip) await new Promise((done) => setTimeout(done, 1_200)); // fail_duration: Caddy forgets the last failure
});
after(async () => {
  caddy?.kill("SIGKILL");
  await backend.down();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

test("intake up: each delivery is in the backend's store, none at its route", { skip }, async () => {
  await startIntake();
  for (let i = 0; i < 20; i++) await toStore(`up-${i}`);
  await toStore("up-push", { event: "push" });
  await toStore("up-pr", { event: "pull_request" });
});

test("intake down: each delivery is at the route", { skip }, async () => {
  for (let i = 0; i < 10; i++) await toRoute(`down-${i}`);
});

test("intake hung: the first reaches the route after 3 s, the next at once", { skip }, async () => {
  await startBroken(() => {});
  const first = await toRoute("hung-1");
  assert.ok(first.ms > 2_500 && first.ms < 6_000, `${first.ms} ms`);
  assert.ok((await toRoute("hung-2")).ms < 1_000);
});

test("intake dies with the request in hand: it is at the route", { skip }, async () => {
  await startBroken((req) => { req.resume(); req.on("end", () => req.socket.destroy()); });
  await toRoute("died-1");
});

test("intake declines (forged, too big, the wrong secret here): it is at the route, and the next good one is in the store", { skip }, async () => {
  await startIntake();
  await toRoute("forged", { signature: sign("something else") });
  await new Promise((done) => setTimeout(done, 1_200));
  await toRoute("big", { body: JSON.stringify("x".repeat(5 * 1024 * 1024)) });
  await new Promise((done) => setTimeout(done, 1_200));
  await toStore("after-declines");
  for (const id of ["rotated-1", "rotated-2"]) await toRoute(id, { signature: sign("{}", "new-secret"), body: "{}" });
});

test("installation events go to the route and leave the intake in use", { skip }, async () => {
  await startIntake();
  await toRoute("inst-1", { event: "installation" });
  await toRoute("inst-2", { event: "installation_repositories" });
  await toStore("after-installation");
});

test("everything else keeps its way, with the intake up and down", { skip }, async () => {
  const others = async () => {
    for (const [url, seen] of [["/cli/inbox", "/http/cli/inbox"], ["/api/webhooks/linear", "/http/api/webhooks/linear"], ["/api/query", "/api/query"], ["/api/storage/abc", "/api/storage/abc"]]) {
      const id = `other-${url}-${backend.routed.length}`;
      assert.equal((await ask(id, { url })).text, "route");
      assert.equal(atRoute(id)[0].url, seen);
    }
    assert.equal((await ask("get", { method: "GET" })).text, "route");
  };
  await others();
  await startIntake();
  await others();
});
