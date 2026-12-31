// `cast spawn --no-memory` asks the server for a session without memory, and a
// spawn without the flag sends nothing about it.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { personEnv } from "./sessionIdentity.js";

const processEntry = path.join(import.meta.dir, "main.ts");
const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) fs.rmSync(h, { recursive: true, force: true }); });

async function spawnBody(args: string[]): Promise<{ bodies: Record<string, any>[]; help: string }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codecast-spawn-no-memory-"));
  homes.push(home);
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codecast", "update-state.json"), JSON.stringify({ lastCheck: new Date().toISOString() }));
  const bodies: Record<string, any>[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/cli/spawn") {
        bodies.push(JSON.parse(raw));
        res.end(JSON.stringify({ conversation_id: "c1", session_id: "s1", short_id: "jx7aaaa" }));
      } else res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing test server address");
    const url = `http://127.0.0.1:${address.port}`;
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: url, site_url: url, auto_update: false }));
    const out = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [processEntry, ...args], { env: { ...personEnv(), HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTOSTART: "1", NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      child.stdout.on("data", (c) => { text += c; });
      child.stderr.on("data", (c) => { text += c; });
      child.on("error", reject);
      child.on("close", () => resolve(text));
    });
    return { bodies, help: out };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("cast spawn --no-memory", () => {
  test("is in the help", async () => {
    expect((await spawnBody(["spawn", "--help"])).help).toContain("--no-memory");
  }, 30_000);

  test("sends the flag with the spawn, and a spawn without it sends none", async () => {
    const quiet = await spawnBody(["spawn", "--no-memory", "--json", "--dir", os.tmpdir(), "do the thing"]);
    expect(quiet.bodies.length).toBe(1);
    expect(quiet.bodies[0].no_memory).toBe(true);
    const plain = await spawnBody(["spawn", "--json", "--dir", os.tmpdir(), "do the thing"]);
    expect(plain.bodies.length).toBe(1);
    expect("no_memory" in plain.bodies[0]).toBe(false);
  }, 60_000);

  test("says that an agent with no switch for its own notes keeps them on, and says nothing for one that has", async () => {
    const gemini = await spawnBody(["spawn", "--no-memory", "--agent", "gemini", "--json", "--dir", os.tmpdir(), "do the thing"]);
    expect(gemini.help).toContain("gemini has no switch for its own notes, so they stay on");
    expect(gemini.bodies[0].no_memory).toBe(true);
    const claude = await spawnBody(["spawn", "--no-memory", "--agent", "claude", "--json", "--dir", os.tmpdir(), "do the thing"]);
    expect(claude.help).not.toContain("stay on");
  }, 60_000);
});
