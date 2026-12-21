// A messaging-only machine runs cast relay, never the full daemon (#469):
// re-running the installer on a signed-in machine runs `cast start`, which
// must neither start the daemon nor write the unit that restarts it.
import { afterEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const roots: string[] = [];
const cli = fileURLToPath(new URL("./main.ts", import.meta.url));

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

test("cast start on a messaging-only machine starts no daemon and writes no autostart", () => {
  const home = mkdtempSync(join(tmpdir(), "codecast-messaging-only-"));
  roots.push(home);
  mkdirSync(join(home, ".codecast"));
  writeFileSync(join(home, ".codecast", "config.json"), JSON.stringify({
    auth_token: "test-only-token",
    convex_url: "https://codecast.invalid",
    messaging_only: true,
  }));
  const run = spawnSync(process.execPath, ["--no-env-file", cli, "start"], {
    env: { PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), NODE_ENV: "test" },
    encoding: "utf-8",
    timeout: 20_000,
  });
  expect(run.stdout).toContain("This machine is messaging-only, so the full daemon does not run here");
  expect(run.status).toBe(1);
  expect(existsSync(join(home, ".codecast", "daemon.pid"))).toBe(false);
  expect(existsSync(join(home, ".config", "systemd", "user", "codecast.service"))).toBe(false);
  expect(existsSync(join(home, "Library", "LaunchAgents", "sh.codecast.daemon.plist"))).toBe(false);
});
