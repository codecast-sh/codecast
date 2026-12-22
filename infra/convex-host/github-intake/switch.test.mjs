// switch.sh against a real Caddy and the real service, with a stand-in for the
// docker command. Needs Caddy 2.11.2 or newer, like caddy.test.mjs:
//   CADDY_BIN=/path/to/caddy node --test switch.test.mjs
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SECRET, until, withRoute, withoutRoute } from "./standin.testkit.mjs";

const CADDY = process.env.CADDY_BIN ?? "caddy";
const here = path.dirname(fileURLToPath(import.meta.url));
const skip = spawnSync(CADDY, ["version"]).status === 0 ? false : "no caddy; set CADDY_BIN";

async function freePort() {
  const server = net.createServer();
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

const DOCKER = `#!/bin/bash
echo "$*" >> "$W/docker.log"
case "$*" in
  "cp "*) cp "$2" "$W/validate.Caddyfile" ;;
  *"caddy validate"*) exec "$CADDY_BIN" validate --adapter caddyfile --config "$W/validate.Caddyfile" ;;
  "kill --signal=USR1 "*) kill -USR1 "$(cat "$W/caddy.pid")" ;;
  "compose exec -T intake node -e "*) GITHUB_APP_WEBHOOK_SECRET=${SECRET} exec node -e "$7" ;;
  "compose logs "*) cat "$W/intake.log" ;;
  "compose stop intake") kill -TERM "$(cat "$W/intake.pid")" ;;
  "compose start intake") kill -0 "$(cat "$W/intake.pid")" 2>/dev/null || "$W/start-intake" ;;
  "exec -i "*) shift 4; CONVEX_SELF_HOSTED_URL="$BACKEND" CONVEX_SELF_HOSTED_ADMIN_KEY=k exec node "$@" ;;
  *) echo "unexpected: docker $*" >&2; exit 99 ;;
esac
`;

/** The host as it is before the switch: Caddy on the old file, the intake running, 60 deliveries a sample. */
async function host({ breakCaddyfile = (s) => s, storedAfter = 60 } = {}) {
  const W = await fs.mkdtemp(path.join(os.tmpdir(), "switch-"));
  const [site, plain, hop, intake] = [await freePort(), await freePort(), await freePort(), await freePort()];
  let switched = false;
  const backend = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const json = (value) => res.end(JSON.stringify(value));
    if (req.url === "/api/mutation") return json({ status: "success", value: JSON.parse(body).args.deliveries.map(() => "ignored") });
    if (req.url === "/api/query") {
      const { from, to } = JSON.parse(body).args;
      return json({ status: "success", value: switched ? storedAfter : 60 * Math.round((to - from) / 1000) });
    }
    json({ success: true, ignored: true });
  });
  await new Promise((done) => backend.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${backend.address().port}`;

  const ports = (config) => config
    .replace("	acme_dns cloudflare {env.CLOUDFLARE_API_TOKEN}", `	local_certs\n	skip_install_trust\n	http_port ${plain}\n	https_port ${site}`)
    .replaceAll(":3210", `:${backend.address().port}`).replaceAll(":3220", `:${intake}`).replaceAll(":3221", `:${hop}`);
  // The host's file has a path that no file here has, and the switch must keep it.
  const old = ports(withoutRoute(withRoute())).replace(" /cli/*\n", " /cli/* /added/on-the-host\n");
  assert.ok(old.includes("/added/on-the-host") && !old.includes("github_app_deliveries"));
  await fs.writeFile(path.join(W, "live"), old);
  for (const part of ["route.caddy", "hop.caddy"]) await fs.writeFile(path.join(W, part), breakCaddyfile(ports(await fs.readFile(path.join(here, part), "utf8"))));
  await fs.mkdir(path.join(W, "bin"));
  await fs.writeFile(path.join(W, "bin/docker"), DOCKER, { mode: 0o755 });
  await fs.writeFile(path.join(W, "start-intake"), `#!/bin/bash
SPOOL_DIR="$W/spool" GITHUB_APP_WEBHOOK_SECRET=${SECRET} BACKEND_URL=${url} PORT=${intake} HOST=127.0.0.1 nohup node "${here}/intake.mjs" >> "$W/intake.log" 2>&1 < /dev/null &
echo $! > "$W/intake.pid"
`, { mode: 0o755 });
  const env = {
    PATH: `${W}/bin:${process.env.PATH}`, HOME: W, W, CADDY_BIN: CADDY, BACKEND: url, SAMPLE_S: "1", SAMPLES: "3",
    INTAKE_URL: `https://convex.codecast.sh:${site}/api/webhooks/github-app`, INTAKE_RESOLVE: `convex.codecast.sh:${site}:127.0.0.1`,
    INTAKE_HEALTH: `http://127.0.0.1:${intake}/healthz`, INTAKE_CURL_FLAGS: "-k", CADDY_PARTS: W,
  };
  const caddy = spawn(CADDY, ["run", "--config", path.join(W, "live"), "--adapter", "caddyfile"], { stdio: "ignore", env });
  await fs.writeFile(path.join(W, "caddy.pid"), String(caddy.pid));
  spawnSync(path.join(W, "start-intake"), { env });
  await until(() => fetch(env.INTAKE_HEALTH).then((r) => r.ok, () => false), "the intake is up");
  // Not spawnSync: the backend curl waits for is in this process.
  const curl = () => new Promise((done) => execFile("curl", ["-sk", "-m", "5", "--resolve", env.INTAKE_RESOLVE, env.INTAKE_URL], (_, out) => done(out)));
  await until(async () => (await curl()).includes("ignored"), "caddy is up");

  return {
    old, live: () => fs.readFile(path.join(W, "live"), "utf8"),
    start() {
      const child = spawn(path.join(here, "switch.sh"), [path.join(W, "live")], { env });
      let output = "";
      const watch = (chunk) => { output += chunk; if (output.includes("before: ")) switched = true; };
      child.stdout.on("data", watch);
      child.stderr.on("data", watch);
      return { child, output: () => output, done: new Promise((done) => child.on("exit", (code) => done({ code, output }))) };
    },
    async close() {
      caddy.kill("SIGKILL");
      spawnSync("bash", ["-c", 'kill -9 "$(cat "$W/intake.pid")"'], { env });
      backend.closeAllConnections();
      backend.close();
      await new Promise((done) => setTimeout(done, 100));
      await fs.rm(W, { recursive: true, force: true });
    },
  };
}

async function on(options, run) {
  const h = await host(options);
  try { await run(h); } finally { await h.close(); }
}
async function assertRestored(h, { code, output }) {
  assert.equal(code, 1, output);
  assert.match(output, /RESTORED: the old Caddyfile is live/);
  assert.doesNotMatch(output, /SWITCHED/);
  assert.equal(await h.live(), h.old);
}

test("a good switch: proved both ways, watched, left in place", { skip }, () => on({}, async (h) => {
  const { code, output } = await h.start().done;
  assert.equal(code, 0, output);
  assert.match(output, /before: 60 deliveries[\s\S]*went through the intake[\s\S]*backend's own route[\s\S]*sample 3 of 3: 60[\s\S]*SWITCHED/);
  assert.match(await h.live(), /handle @github_app_deliveries/);
  assert.match(await h.live(), /\/added\/on-the-host/);
  // A second run changes nothing.
  const again = await h.start().done;
  assert.equal(again.code, 1);
  assert.match(again.output, /already has the intake route/);
}));

test("the Caddyfile that answered 200 and delivered nothing is undone", { skip }, () => on({ breakCaddyfile: (s) => s.replace("\nhttp://:", "\nhttp://127.0.0.1:") }, async (h) => {
  const result = await h.start().done;
  await assertRestored(h, result);
  assert.match(result.output, /did not go through the intake; the answer was ''/);
}));

test("a Caddyfile that does not parse is never put in place", { skip }, () => on({ breakCaddyfile: (s) => s.replace("lb_policy first", "no_such_directive") }, async (h) => {
  const { code, output } = await h.start().done;
  assert.notEqual(code, 0);
  assert.doesNotMatch(output, /RESTORED|SWITCHED/);
  assert.equal(await h.live(), h.old);
}));

test("fewer deliveries stored afterwards: undone", { skip }, () => on({ storedAfter: 20 }, async (h) => {
  const result = await h.start().done;
  await assertRestored(h, result);
  assert.match(result.output, /fell below half of 60/);
}));

test("the person's session drops halfway: undone", { skip }, () => on({}, async (h) => {
  const run = h.start();
  await until(() => run.output().includes("the ping went through the intake"), "it is halfway", 30_000);
  run.child.kill("SIGHUP");
  await assertRestored(h, await run.done);
}));
