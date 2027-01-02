import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { STRANDED_PENDING_MS } from "@codecast/shared/contracts/runStart";
import { ACQUIRE_WAIT_MS, acquireFailureLine, acquireStoppedLine, acquireWithin, castResult } from "./flowAcquire.js";

test("a child cast that never started gives the spawn's reason, not an empty line (ct-98253)", () => {
  const r = castResult(spawnSync("cast-not-on-this-path", ["ws", "acquire", "run-ct-1"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } }));
  expect(r.code).toBe(1);
  const line = acquireFailureLine("run-ct-1", r.out, r.err);
  expect(line).toStartWith("Could not make the worktree for the change: ");
  expect(line).toContain("cast-not-on-this-path");
});

test("a broken worktree is named with its failed checks and the way to repair it, never as raw JSON", () => {
  const out = JSON.stringify({ name: "change-ct-9", state: "broken", contract: { ok: false, failures: [{ name: "install", reason: "bun install exited 1" }], warnings: [] } });
  const line = acquireFailureLine("change-ct-9", out, "");
  expect(line).toBe("The worktree change-ct-9 for the change is broken (install: bun install exited 1). Repair it with cast ws heal change-ct-9, or remove it with cast ws destroy change-ct-9, then run this again.");
  expect(line).not.toContain("{");
  expect(acquireFailureLine("w", "", "acquire failed: branch x is checked out elsewhere")).toBe("Could not make the worktree for the change: acquire failed: branch x is checked out elsewhere");
});

// ct-112040: `cast flow run` printed "making worktree change-ct-111313" and waited 48+ minutes on an acquire that never
// returned, saying nothing. Its wait is bounded, and running out of it says what the acquire was last doing.

const scratch = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const alive = (marker: string) => spawnSync("pgrep", ["-f", marker], { encoding: "utf-8" }).stdout.trim().split("\n").filter(Boolean).length;
const sh = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=t", ...args], { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
};

test("an acquire that never returns is stopped at the bound, with every process under it, and says the step it was on", async () => {
  const dir = scratch("acquire-hang-");
  const marker = `acquire-hang-${process.pid}-${Date.now()}`;
  const script = path.join(dir, "fake-cast.sh");
  // A stand-in for `cast ws acquire`: it names its step, then waits on an install that never ends.
  fs.writeFileSync(script, `echo "acquire: adding the git worktree on b" >&2\necho "acquire: running setup install \\\`bun install\\\`" >&2\nbash -c 'exec -a ${marker} sleep 300' &\nwait\n`);
  const started = Date.now();
  const r = await acquireWithin(["ws", "acquire", "change-ct-1"], dir, { waitMs: 1_500, castArgv: ["bash", script] });
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(r.stopped).toEqual({ afterMs: 1_500, doing: "acquire: running setup install `bun install`" });
  expect(alive(marker)).toBe(0);
  expect(acquireStoppedLine("change-ct-1", r.stopped!)).toBe(
    'Could not make the worktree change-ct-1 for the change: cast ws acquire was still at "running setup install `bun install`" after 2 seconds, so it was stopped and no run started. Run this again to retry; it takes over what the stopped acquire left.',
  );
  expect(acquireStoppedLine("w", { afterMs: 20 * 60_000, doing: null })).toContain("was still running and said nothing after 20 minutes");
});

test("an acquire that exits is read at once, even when a process its setup left keeps the pipe open", async () => {
  const dir = scratch("acquire-exit-");
  const marker = `acquire-left-${process.pid}-${Date.now()}`;
  const r = await acquireWithin([], dir, { waitMs: 60_000, castArgv: ["bash", "-c", `(exec -a ${marker} sleep 30 &) ; echo '{"state":"ready"}'`] });
  expect(r).toEqual({ code: 0, out: '{"state":"ready"}\n', err: "" });
  spawnSync("pkill", ["-f", marker]);
});

test("a real ws acquire whose setup hangs is stopped, and the reason names the setup command and its log", async () => {
  const root = fs.realpathSync(scratch("acquire-real-"));
  const config = scratch("acquire-config-");
  const marker = `acquire-setup-${process.pid}-${Date.now()}`;
  sh(root, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(root, ".codecast"));
  fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), `[setup]\ninstall = ["exec -a ${marker} sleep 300"]\n`);
  fs.writeFileSync(path.join(root, "a.ts"), "one\n");
  sh(root, "add", ".");
  sh(root, "commit", "-q", "-m", "init");
  const env = { ...process.env };
  process.env.CODECAST_DIR = config;
  process.env.CODECAST_NO_AUTOSTART = "1";
  try {
    const main = path.join(import.meta.dir, "main.ts");
    const r = await acquireWithin(["ws", "acquire", "change-ct-2", "--branch", "codecast/change-ct-2", "--skip-pool", "--no-ports", "--json"], root, { waitMs: 8_000, castArgv: [process.execPath, main] });
    expect(r.stopped?.doing).toMatch(new RegExp(`^acquire: running setup install \`exec -a ${marker} sleep 300\` \\(its output: ${root}/\\.codecast/worktrees/change-ct-2/\\.codecast/logs/setup-.*\\.log\\)$`));
    expect(alive(marker)).toBe(0);
  } finally {
    process.env = env;
  }
}, 30_000);

test("a setup step or hook that leaves a process holding its output does not hold ws acquire: it finishes ready in seconds", async () => {
  const root = fs.realpathSync(scratch("acquire-leftover-"));
  const config = scratch("acquire-config-");
  const marker = `acquire-leftover-${process.pid}-${Date.now()}`;
  sh(root, "init", "-q", "-b", "main");
  fs.mkdirSync(path.join(root, ".codecast/hooks"), { recursive: true });
  fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), `[setup]\ninstall = ["(exec -a ${marker}-setup sleep 900 &) ; echo installed"]\n`);
  fs.writeFileSync(path.join(root, ".codecast/hooks/after-create.sh"), `(exec -a ${marker}-hook sleep 900 &)\necho hooked\n`);
  fs.writeFileSync(path.join(root, "a.ts"), "one\n");
  sh(root, "add", ".");
  sh(root, "commit", "-q", "-m", "init");
  const env = { ...process.env };
  process.env.CODECAST_DIR = config;
  process.env.CODECAST_NO_AUTOSTART = "1";
  try {
    const started = Date.now();
    const r = await acquireWithin(["ws", "acquire", "change-ct-3", "--branch", "codecast/change-ct-3", "--skip-pool", "--no-ports", "--json"], root, { waitMs: 25_000, castArgv: [process.execPath, path.join(import.meta.dir, "main.ts")] });
    expect(r.stopped).toBeUndefined();
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out.trim().split("\n").pop()!)).toMatchObject({ name: "change-ct-3", state: "ready" });
    expect(Date.now() - started).toBeLessThan(20_000);
  } finally {
    process.env = env;
    spawnSync("pkill", ["-f", marker]);
  }
}, 40_000);

// ct-121887: the server failed a pending run after half this wait, so runs waiting their turn for a worktree died in the queue.
test("the wait for a worktree ends before the server gives its run up, with minutes to spare", () => {
  expect(STRANDED_PENDING_MS - ACQUIRE_WAIT_MS).toBeGreaterThanOrEqual(5 * 60_000);
});
