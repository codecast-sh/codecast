import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexAppServer } from "./codexAppServer.js";
import { machineCodexHome } from "./codexAuthDecode.js";
import { codexHomeOfKind } from "./codexProfileInventory.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const roots: string[] = [];
const servers: CodexAppServer[] = [];
const saved = process.env.CODEX_HOME;
const savedOverride = process.env.CODECAST_CODEX_HOME;

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-app-server-home-"));
  roots.push(dir);
  return dir;
}

/** A stand-in for `codex` that records the CODEX_HOME it was started with. */
function fakeCodex(root: string): { binary: string; seen: string } {
  const binary = path.join(root, "codex");
  const seen = path.join(root, "seen-home");
  fs.writeFileSync(binary, `#!/bin/sh\nprintf '%s' "\${CODEX_HOME-unset}" > '${seen}'\nexec sleep 30\n`, { mode: 0o755 });
  return { binary, seen };
}

afterEach(() => {
  for (const server of servers.splice(0)) server.stop();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (saved === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = saved;
  if (savedOverride === undefined) delete process.env.CODECAST_CODEX_HOME;
  else process.env.CODECAST_CODEX_HOME = savedOverride;
});

describe("CodexAppServer under another CODEX_HOME", () => {
  test("starts the process with the home it was given", async () => {
    const root = tmp();
    const home = path.join(root, "profile-home");
    const { binary, seen } = fakeCodex(root);
    process.env.CODEX_HOME = path.join(root, "machine-home");
    const server = new CodexAppServer({ log: () => {}, codexBinary: binary, codexHome: home });
    servers.push(server);
    server.on("error", () => {}); // stopping with the handshake pending reports it
    server.start();
    await pollUntil(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8") !== "", "the fake codex to start");
    expect(fs.readFileSync(seen, "utf8")).toBe(home);
  });

  test("a server with no home leaves the environment as it is", async () => {
    const root = tmp();
    const { binary, seen } = fakeCodex(root);
    process.env.CODEX_HOME = path.join(root, "machine-home");
    const server = new CodexAppServer({ log: () => {}, codexBinary: binary });
    servers.push(server);
    server.on("error", () => {}); // stopping with the handshake pending reports it
    server.start();
    await pollUntil(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8") !== "", "the fake codex to start");
    expect(fs.readFileSync(seen, "utf8")).toBe(path.join(root, "machine-home"));
  });

  test("the machine's own server runs in the home every answer about the machine's home names", async () => {
    const root = tmp();
    const { binary, seen } = fakeCodex(root);
    const cases: Array<[string, { codex?: string; override?: string }]> = [
      ["nothing set", {}],
      ["CODEX_HOME set", { codex: path.join(root, "codex-home") }],
      ["CODECAST_CODEX_HOME set", { override: path.join(root, "override-home") }],
      ["both set", { codex: path.join(root, "codex-home"), override: path.join(root, "override-home") }],
    ];
    for (const [label, env] of cases) {
      fs.rmSync(seen, { force: true });
      if (env.codex) process.env.CODEX_HOME = env.codex;
      else delete process.env.CODEX_HOME;
      if (env.override) process.env.CODECAST_CODEX_HOME = env.override;
      else delete process.env.CODECAST_CODEX_HOME;
      const server = new CodexAppServer({ log: () => {}, codexBinary: binary });
      servers.push(server);
      server.on("error", () => {});
      server.start();
      await pollUntil(() => fs.existsSync(seen) && fs.readFileSync(seen, "utf8") !== "", `the fake codex to start (${label})`);
      // Codex falls back to ~/.codex when its environment names no home.
      const ran = fs.readFileSync(seen, "utf8");
      expect([label, codexHomeOfKind("work", "machine")]).toEqual([label, ran === "unset" ? path.join(os.homedir(), ".codex") : ran]);
      expect(machineCodexHome()).toBe(codexHomeOfKind("work", "machine"));
      server.stop();
    }
  });

  test("a login change in the machine's home does not restart a profile's server, one in its own home does", async () => {
    const root = tmp();
    const home = path.join(root, "profile-home");
    const machine = path.join(root, "machine-home");
    fs.mkdirSync(home);
    fs.mkdirSync(machine);
    const login = (dir: string, account: string) => fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: account } }));
    login(home, "profile-account");
    login(machine, "first");
    process.env.CODEX_HOME = machine;
    // A codex that answers the handshake and records every start.
    const starts = path.join(root, "starts");
    const binary = path.join(root, "codex-handshake");
    fs.writeFileSync(binary, `#!${process.execPath}
require("fs").appendFileSync(${JSON.stringify(starts)}, "x");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id !== undefined) process.stdout.write(JSON.stringify({ id: request.id, result: { userAgent: "fake" } }) + "\\n");
});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    const server = new CodexAppServer({ log: () => {}, codexBinary: binary, codexHome: home });
    servers.push(server);
    const ready = new Promise<void>((resolve) => server.once("ready", () => resolve()));
    server.start();
    await ready;
    const started = () => fs.readFileSync(starts, "utf8").length;
    expect(started()).toBe(1);

    login(machine, "second");
    expect(server.loginChanged()).toBe(false);
    expect(await server.restartIfAuthChanged()).toBe(false);
    expect(started()).toBe(1);

    login(home, "another-account");
    expect(server.loginChanged()).toBe(true);
    expect(await server.restartIfAuthChanged()).toBe(true);
    expect(server.loginChanged()).toBe(false);
    expect(started()).toBe(2);
    expect(server.running).toBe(true);
  });
});

describe("rate limits through a running server", () => {
  /** A codex that answers the handshake and account/rateLimits/read from one process, and records every start. */
  function rateLimitCodex(root: string, answer: string): { binary: string; starts: string } {
    const starts = path.join(root, "starts");
    const binary = path.join(root, "codex-limits");
    fs.writeFileSync(binary, `#!${process.execPath}
require("fs").appendFileSync(${JSON.stringify(starts)}, "x");
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  if (request.method === "account/rateLimits/read") process.stdout.write(JSON.stringify(${answer}) + "\\n");
  else process.stdout.write(JSON.stringify({ id: request.id, result: { userAgent: "fake" } }) + "\\n");
});
setInterval(() => {}, 1000);
`, { mode: 0o755 });
    return { binary, starts };
  }

  test("reads the limits from the process it already runs, starting none of its own", async () => {
    const root = tmp();
    const { binary, starts } = rateLimitCodex(root, '{ id: request.id, result: { rateLimits: { limitId: "codex", planType: "pro" } } }');
    const server = new CodexAppServer({ log: () => {}, codexBinary: binary, codexHome: path.join(root, "profile-home") });
    servers.push(server);
    const ready = new Promise<void>((resolve) => server.once("ready", () => resolve()));
    server.start();
    await ready;
    expect(await server.rateLimitsRead()).toEqual({ rateLimits: { limitId: "codex", planType: "pro" } });
    expect(fs.readFileSync(starts, "utf8")).toBe("x");
  });

  test("a refusal, or a server that is not running, reads as null", async () => {
    const root = tmp();
    const { binary } = rateLimitCodex(root, '{ id: request.id, error: { message: "not signed in" } }');
    const server = new CodexAppServer({ log: () => {}, codexBinary: binary, codexHome: path.join(root, "profile-home") });
    servers.push(server);
    expect(await server.rateLimitsRead()).toBeNull();
    const ready = new Promise<void>((resolve) => server.once("ready", () => resolve()));
    server.start();
    await ready;
    expect(await server.rateLimitsRead()).toBeNull();
  });
});

