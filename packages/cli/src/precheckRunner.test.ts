// The three answers a `--precheck` gate can give, and what each one means for
// the firing: exit 0 runs it, a non-zero exit skips it, and a command that
// never answers is a skip too rather than a stalled trigger.

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTriggerPrecheck } from "./precheckRunner.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { triggerPrecheckPassed, describeTriggerPrecheckFailure } from "@codecast/shared/contracts";

function withCwd(run: (cwd: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "cast-precheck-test-"));
    try {
      await run(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

describe("runTriggerPrecheck", () => {

  test(
    "a gate finds the CLIs an agent would, even under launchd's bare PATH",
    withCwd(async (cwd) => {
      // The daemon under launchd has PATH=/usr/bin:/bin:/usr/sbin:/sbin. A gate
      // that names bun, rg or cast must still resolve them from the user's
      // install directories, or it exits 127 on every firing and the trigger
      // is dead without saying so.
      const home = join(cwd, "home");
      mkdirSync(join(home, ".bun", "bin"), { recursive: true });
      const gate = join(home, ".bun", "bin", "fake-gate");
      writeFileSync(gate, "#!/bin/sh\nexit 0\n");
      chmodSync(gate, 0o755);
      const saved = { PATH: process.env.PATH, HOME: process.env.HOME };
      process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
      process.env.HOME = home;
      try {
        const result = await runTriggerPrecheck({ command: "fake-gate", cwd });
        expect(result.exitCode).toBe(0);
        expect(triggerPrecheckPassed(result)).toBe(true);
      } finally {
        process.env.PATH = saved.PATH;
        process.env.HOME = saved.HOME;
      }
    }),
  );
  test(
    "exit 0 passes and the run proceeds",
    withCwd(async (cwd) => {
      const result = await runTriggerPrecheck({ command: "exit 0", cwd });
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
      expect(result.error).toBeUndefined();
      expect(triggerPrecheckPassed(result)).toBe(true);
    }),
  );

  test(
    "a non-zero exit fails, keeping the code and the command's output",
    withCwd(async (cwd) => {
      const result = await runTriggerPrecheck({
        command: "echo nothing changed; echo details >&2; exit 7",
        cwd,
      });
      expect(result.exitCode).toBe(7);
      expect(result.timedOut).toBe(false);
      expect(result.output).toContain("nothing changed");
      expect(result.output).toContain("details");
      expect(triggerPrecheckPassed(result)).toBe(false);
      expect(describeTriggerPrecheckFailure(result)).toStartWith("precheck exited 7: ");
    }),
  );

  test(
    "a command that never answers times out, and its children die with it",
    withCwd(async (cwd) => {
      const started = Date.now();
      const result = await runTriggerPrecheck({
        command: "sleep 30 | cat",
        cwd,
        timeoutMs: 300,
      });
      expect(result.timedOut).toBe(true);
      // A timeout's exit status is the signal, which says nothing about the
      // check — the runner refuses to report one.
      expect(result.exitCode).toBeUndefined();
      expect(triggerPrecheckPassed(result)).toBe(false);
      expect(describeTriggerPrecheckFailure(result)).toContain("timed out");
      // It returns on the timeout, not when the sleep would have finished.
      expect(Date.now() - started).toBeLessThan(10_000);
    }),
  );

  test(
    "a command that times out leaves nothing it started running, a setsid child that ignores TERM included",
    withCwd(async (cwd) => {
      const pidFile = join(cwd, "child.pid");
      const result = await runTriggerPrecheck({
        command: `perl -MPOSIX -e 'POSIX::setsid(); $SIG{TERM}="IGNORE"; sleep 600' >/dev/null 2>&1 & echo $! > ${pidFile}; wait`,
        cwd,
        timeoutMs: 300,
      });
      const child = Number(readFileSync(pidFile, "utf8"));
      const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
      try {
        expect(result.timedOut).toBe(true);
        await pollUntil(() => !alive(), "the setsid child to end", { ms: 5000 });
      } finally {
        try { process.kill(child, "SIGKILL"); } catch {}
      }
    }),
    30_000,
  );

  test(
    "the command runs in the directory it was given",
    withCwd(async (cwd) => {
      const result = await runTriggerPrecheck({ command: "pwd", cwd });
      expect(result.exitCode).toBe(0);
      // macOS resolves /var through a symlink, so compare the leaf.
      expect(result.output?.trim().endsWith(cwd.split("/").pop()!)).toBe(true);
    }),
  );

  test(
    "agent env markers never reach the command",
    withCwd(async (cwd) => {
      process.env.CLAUDE_CODE_CHILD_SESSION = "1";
      try {
        const result = await runTriggerPrecheck({
          command: 'echo "marker=[${CLAUDE_CODE_CHILD_SESSION:-}]"',
          cwd,
        });
        expect(result.output).toContain("marker=[]");
      } finally {
        delete process.env.CLAUDE_CODE_CHILD_SESSION;
      }
    }),
  );

  test(
    "output is capped, keeping the tail where the failure explains itself",
    withCwd(async (cwd) => {
      const result = await runTriggerPrecheck({
        command: `for i in $(seq 1 3000); do echo "line $i"; done; exit 1`,
        cwd,
      });
      expect(result.output!.length).toBeLessThanOrEqual(2000);
      expect(result.output).toContain("line 3000");
      expect(result.output).not.toContain("line 1\n");
    }),
  );
});
