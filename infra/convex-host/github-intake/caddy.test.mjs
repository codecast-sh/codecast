// The real ../Caddyfile, in front of the real intake and a stand-in for the
// backend's webhook route. It needs Caddy 2.11.2 or newer, which CI does not
// have, and skips without it. Run it with the version the host runs:
//   CADDY_BIN=/path/to/caddy node --test caddy.test.mjs
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createIntake } from "./intake.mjs";
import { SECRET, deliver, sign, until } from "./standin.testkit.mjs";

const CADDY = process.env.CADDY_BIN ?? "caddy";
const skip = spawnSync(CADDY, ["version"]).status === 0 ? false : "no caddy; set CADDY_BIN";

let dir, site, routePort, intakePort, caddy, route, closers = [];
const reached = []; // What the backend's own webhook route received.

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

before(async () => {
  if (skip) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "caddy-"));
  route = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    reached.push({ url: req.url, id: req.headers["x-github-delivery"], signature: req.headers["x-hub-signature-256"], body: Buffer.concat(chunks).toString() });
    res.end("route");
  });
  routePort = await listen(route);
  [site, intakePort] = [await freePort(), await freePort()];
  const hop = await freePort();
  let config = await fs.readFile(new URL("../Caddyfile", import.meta.url), "utf8");
  const swap = (from, to) => { assert.ok(config.includes(from), `the Caddyfile has ${from}`); config = config.replaceAll(from, to); };
  swap("	acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}", "	auto_https off");
  swap("\nconvex.codecast.sh {", `\n:${site} {`);
  swap("127.0.0.1:3210", `127.0.0.1:${routePort}`);
  swap("127.0.0.1:3220", `127.0.0.1:${intakePort}`);
  swap("127.0.0.1:3221", `127.0.0.1:${hop}`);
  await fs.writeFile(path.join(dir, "Caddyfile"), config);
  caddy = spawn(CADDY, ["run", "--config", path.join(dir, "Caddyfile")], { stdio: "ignore", env: { HOME: dir, PATH: process.env.PATH } });
  await until(async () => (await deliver(site, "warm-up", { event: "installation" })).status === 200, "caddy answers");
});
after(async () => {
  caddy?.kill();
  route?.closeAllConnections();
  route?.close();
  for (const close of closers) await close();
  if (dir) await fs.rm(dir, { recursive: true, force: true });
});

const viaCaddy = (id, options = {}) => deliver(site, id, { path: "/api/webhooks/github-app", ...options });
const body = JSON.stringify({ action: "completed", pad: "x".repeat(500_000) });
/** Went to the backend's own route, whole and unchanged. */
async function assertRoute(id, options = {}) {
  const answer = await viaCaddy(id, { body, ...options });
  assert.equal(answer.text, "route", `${id}: ${answer.status}`);
  const got = reached.findLast((r) => r.id === id);
  assert.equal(got.url, "/http/api/webhooks/github-app");
  assert.equal(got.body, options.body ?? body);
  assert.equal(got.signature, options.signature ?? sign(options.body ?? body));
  return answer;
}
const recovered = () => new Promise((done) => setTimeout(done, 1_100)); // fail_duration

test("the intake is down: the route gets every delivery", { skip }, async () => {
  for (let i = 0; i < 5; i++) await assertRoute(`down-${i}`);
});

test("the intake hangs: the route gets it after 3 s, and the next ones at once", { skip }, async () => {
  await recovered();
  const stuck = http.createServer(() => {});
  await listen(stuck, intakePort);
  const first = await assertRoute("hang-1");
  assert.ok(first.ms > 2_500 && first.ms < 5_000, `${first.ms} ms`);
  assert.ok((await assertRoute("hang-2")).ms < 1_000);
  stuck.closeAllConnections();
  await new Promise((done) => stuck.close(done));
});

test("the intake dies mid-request: the route gets it", { skip }, async () => {
  await recovered();
  const dying = http.createServer((req) => { req.resume(); req.on("end", () => req.socket.destroy()); });
  await listen(dying, intakePort);
  await assertRoute("reset-1");
  await new Promise((done) => dying.close(done));
});

test("the intake is up: it takes deliveries, and what it declines reaches the route", { skip }, async () => {
  await recovered();
  const intake = await createIntake({ dir, secret: SECRET, backend: "http://127.0.0.1:1", log: () => {} });
  await listen(intake.server, intakePort);
  closers.push(() => intake.stop());
  const before = reached.length;
  for (let i = 0; i < 20; i++) assert.match((await viaCaddy(`up-${i}`, { body })).text, /queued/);
  assert.equal(reached.length, before);

  await assertRoute("installation", { event: "installation" });
  await assertRoute("installation_repositories", { event: "installation_repositories" });
  assert.match((await viaCaddy("up-still", { body })).text, /queued/, "an installation event does not send the rest around the intake");

  await assertRoute("forged", { signature: sign(body, "other-secret") });
  await recovered();
  await assertRoute("big", { body: JSON.stringify("x".repeat(5 * 1024 * 1024)) });
  await recovered();
  assert.match((await viaCaddy("up-again", { body })).text, /queued/);
});

test("secret rotated, the intake still on the old one: the route gets every delivery whole", { skip }, async () => {
  for (const id of ["rotated-1", "rotated-2", "rotated-3"]) await assertRoute(id, { signature: sign(body, "new-secret") });
  await recovered();
});

test("other webhooks and other methods keep their route", { skip }, async () => {
  assert.equal((await deliver(site, "linear", { path: "/api/webhooks/linear" })).text, "route");
  assert.equal(reached.at(-1).url, "/http/api/webhooks/linear");
  assert.equal((await fetch(`http://127.0.0.1:${site}/api/webhooks/github-app`)).status, 200);
});
