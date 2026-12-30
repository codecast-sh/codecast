import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAIN = path.join(import.meta.dir, "../main.ts");
const REFUSAL = "Archive is reserved for its records (records, until lifted) and takes no new work. Choose another machine with --device <another machine>.";
const PARENT = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function fixture(refusal = REFUSAL, status = 400) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "records-cli-"));
  const bodies: Array<{ route: string; body: any }> = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    const route = new URL(req.url).pathname;
    const body = await req.json().catch(() => ({}));
    bodies.push({ route, body });
    if (route === "/cli/workflow-runs/create" || route === "/cli/spawn") return Response.json({ error: refusal }, { status });
    if (route === "/cli/workflows/upsert") return Response.json({ id: "workflow-test" });
    if (route === "/cli/role/self") return Response.json(null);
    return Response.json({});
  } });
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.writeFileSync(path.join(home, ".codecast/config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }), { flag: "wx" });
  const run = async (args: string[], spawner = false) => {
    const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH!, HOME: home, TMPDIR: os.tmpdir(), NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", CODECAST_NO_AUTO_UPDATE: "1", ...(spawner ? { CODECAST_SESSION_ID: PARENT } : {}) },
      stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 60_000,
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err };
  };
  // Retain the fixture files; callers may be operating under a no-cleanup hold.
  return { home, bodies, server, run };
}

for (const spawner of [false, true]) {
  test(`foreground refusal prevents the first script node (spawner: ${spawner})`, async () => {
    const f = await fixture();
    const marker = path.join(f.home, "must-not-run");
    const graph = path.join(f.home, "local.cast");
    fs.writeFileSync(graph, `digraph local { start [shape=Mdiamond]; script [shape=parallelogram, script="touch ${marker}"]; exit [shape=Msquare]; start -> script -> exit; }`, { flag: "wx" });
    try {
      const r = await f.run(["workflow", "run", graph], spawner);
      expect(r.code).toBe(1);
      expect(r.err).toContain(REFUSAL);
      expect(fs.existsSync(marker)).toBe(false);
      const registrations = f.bodies.filter((b) => b.route === "/cli/workflow-runs/create");
      expect(registrations).toHaveLength(1);
      expect(registrations[0].body.run_on_device).toBeString();
      expect(registrations[0].body.run_on_device.length).toBeGreaterThan(0);
      expect(registrations[0].body.detach).toBeUndefined();
      expect(!!registrations[0].body.spawner_session).toBe(spawner);
    } finally { f.server.stop(true); }
  }, 90_000);
}

test("a refused spawn response never prints spawned or promises a wake", async () => {
  const f = await fixture();
  try {
    const r = await f.run(["spawn", "--subagent", PARENT, "--device", "rec", "--", "check the fixture"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(REFUSAL);
    expect(r.out).not.toContain("spawned");
    expect(r.out).not.toContain("wakes you");
    expect(f.bodies.filter((b) => b.route === "/cli/spawn")).toHaveLength(1);
  } finally { f.server.stop(true); }
}, 90_000);

// Preserve the existing fail-closed handling of every answered refusal, not only records reservations.
test("an unauthorized unbound foreground run never executes its first script node", async () => {
  const f = await fixture("Not authorized", 401);
  const marker = path.join(f.home, "must-not-run");
  const graph = path.join(f.home, "local.cast");
  fs.writeFileSync(graph, `digraph local { start [shape=Mdiamond]; script [shape=parallelogram, script="touch ${marker}"]; exit [shape=Msquare]; start -> script -> exit; }`, { flag: "wx" });
  try {
    const r = await f.run(["workflow", "run", graph]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Not authorized");
    expect(fs.existsSync(marker)).toBe(false);
    expect(f.bodies.filter((b) => b.route === "/cli/workflow-runs/create")).toHaveLength(1);
  } finally { f.server.stop(true); }
}, 90_000);
