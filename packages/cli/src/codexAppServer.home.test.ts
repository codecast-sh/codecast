import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CodexAppServer } from "./codexAppServer.js";
import { pollUntil } from "./test-helpers/pollUntil.js";

const roots: string[] = [];
const servers: CodexAppServer[] = [];
const saved = process.env.CODEX_HOME;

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

  test("a login change in the machine's home does not restart a profile's server", async () => {
    const root = tmp();
    const home = path.join(root, "profile-home");
    const machine = path.join(root, "machine-home");
    fs.mkdirSync(home);
    fs.mkdirSync(machine);
    const login = (dir: string, account: string) => fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ auth_mode: "chatgpt", tokens: { account_id: account } }));
    login(home, "profile-account");
    login(machine, "first");
    process.env.CODEX_HOME = machine;
    const server = new CodexAppServer({ log: () => {}, codexHome: home });
    servers.push(server);
    (server as any).process = { exitCode: null, kill: () => true };
    (server as any).initialized = true;
    (server as any).authIdentityAtSpawn = "chatgpt:profile-account";
    login(machine, "second");
    expect(await server.restartIfAuthChanged()).toBe(false);
    login(home, "another-account");
    (server as any).restartForAuthChange = async () => {};
    expect(await server.restartIfAuthChanged()).toBe(true);
    (server as any).process = null;
  });
});
