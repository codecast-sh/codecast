import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

const bootMs = Math.max(20_000, loadScaledMs(10_000));
const decision = { id: "qd76jaeaaaaaaaaaaaaaaaaaaaaaaaaa", title: "Use Convex", rationale: "Better TypeScript", created_at: "2026-12-01T00:00:00.000Z" };

async function decisions(args: string[], oldServer = false) {
  const calls: Array<{ path: string; body: any }> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const body: any = await req.json().catch(() => ({}));
      if (!path.startsWith("/cli/decisions")) return Response.json({});
      calls.push({ path, body });
      if (path === "/cli/decisions/delete") return Response.json({ success: true });
      if (body.id && !oldServer && !decision.id.startsWith(body.id)) return Response.json({ error: `No decision ${body.id} you can read` }, { status: 400 });
      return Response.json({ decisions: [decision], count: 1 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), "decisions-show-"));
  mkdirSync(join(home, ".codecast"));
  writeFileSync(join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), "decisions", ...args], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: bootMs, killSignal: "SIGKILL",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, calls };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test("show prints one decision by id, and says so when there is none", async () => {
  const [found, missing] = await Promise.all([decisions(["show", "qd76jae"]), decisions(["show", "qd7none"])]);
  expect(found.code).toBe(0);
  expect(found.out).toContain("[decision qd76jae] 2026-12-01 - Use Convex");
  expect(found.calls[0]!.body.id).toBe("qd76jae");
  expect(missing.code).toBe(1);
  expect(missing.err).toContain("No decision qd7none you can read");
}, bootMs + 5_000);

test("search takes its words, and delete sends the full id of a short one", async () => {
  const [search, del] = await Promise.all([decisions(["search", "convex"]), decisions(["delete", "qd76jae"])]);
  expect(search.code).toBe(0);
  expect(search.calls[0]!.body.search).toBe("convex");
  expect(del.code).toBe(0);
  expect(del.calls.at(-1)).toMatchObject({ path: "/cli/decisions/delete", body: { decision_id: decision.id } });
}, bootMs + 5_000);

test("delete never takes a server's unrelated row for the id", async () => {
  const r = await decisions(["delete", "qd7none"], true);
  expect(r.code).toBe(1);
  expect(r.calls.map((c) => c.path)).toEqual(["/cli/decisions"]);
}, bootMs + 5_000);
