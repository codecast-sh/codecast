import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScaledMs } from "../test-helpers/machineLoad.js";

const bootMs = Math.max(20_000, loadScaledMs(10_000));

/** `cast devices allow Mini …` where Mini stands as `device` says. */
async function allow(device: Record<string, unknown>, args: string[] = []) {
  const server = Bun.serve({
    port: 0,
    fetch: (req) => Response.json(new URL(req.url).pathname === "/api/query"
      ? { status: "success", value: [{ device_id: "mini-1", label: "Mini", online: true, ...device }], logLines: [] }
      : { status: "success", value: {}, logLines: [] }),
  });
  const home = mkdtempSync(join(tmpdir(), "devices-allow-"));
  mkdirSync(join(home, ".codecast"));
  writeFileSync(join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../main.ts"), "devices", "allow", "Mini", ...args], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: bootMs, killSignal: "SIGKILL",
    });
    const [code, out] = await Promise.all([child.exited, new Response(child.stdout).text()]);
    return { code, out };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test("an empty list stops sessions only on a machine kept for its records, and the answer says which one this is", async () => {
  const [open, emptied, line, kept, listed] = await Promise.all([
    allow({}), allow({}, ["none"]), allow({ reserved_for: "Union line" }),
    allow({ reserved_for: "records, for a test" }),
    allow({ reserved_for: "records, for a test", records_allow: [{ conversation_id: "conv-a", move: true }, { conversation_id: "conv-b" }] }),
  ]);
  for (const r of [open, emptied, line]) {
    expect(r.out).toContain("not kept for its records: no list applies, and none holds a session back here");
    expect(r.out).not.toContain("no session may go on");
  }
  expect(kept.out).toContain("no session may go on over a usage limit");
  expect(listed.out).toContain("conv-a  goes on when named, may change account");
  expect(listed.out).toContain("conv-b  goes on when named, on the account it has");
  for (const r of [open, emptied, line, kept, listed]) expect(r.code).toBe(0);
}, bootMs + 5_000);
