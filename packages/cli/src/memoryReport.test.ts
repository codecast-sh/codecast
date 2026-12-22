import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { oldSessions } from "./memoryReport.js";
import { renderQueueReport } from "./queueCommand.js";

test("count service agent roots once and leave the shared app-server out", () => {
  const dir = mkdtempSync(join(tmpdir(), "service-agents-"));
  try {
    expect(oldSessions(dir, dir)).toBeNull();
    const rows = [
      [2, 1, "cast", "_claude-sdk-host"], [3, 2, "claude"], [4, 1, "codex", "app-server"],
      [5, 1, "node", "/bin/codex"], [6, 5, "codex"], [7, 1, "tmux"], [8, 7, "bash"],
    ] as const;
    for (const [pid, parent, command, arg] of rows) {
      mkdirSync(join(dir, String(pid)));
      writeFileSync(join(dir, String(pid), "stat"), pid + " (" + command + ") S " + parent);
      writeFileSync(join(dir, String(pid), "cmdline"), command + "\0" + (arg ?? ""));
    }
    writeFileSync(join(dir, "cgroup.procs"), rows.map(row => row[0]).join("\n"));
    expect(oldSessions(dir, dir)).toBe(2);
    writeFileSync(join(dir, "cgroup.procs"), "4\n7\n8");
    expect(oldSessions(dir, dir)).toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the queue separates anonymous use from cache and gives the service budget", () => {
  const gib = 1024 ** 3;
  const report = renderQueueReport({
    check: { cap: 1, running: [], waiting: [] }, interactive_jobs: { cap: 1, running: [], waiting: [] },
    slots: [], workers: { error: "offline" },
    memory: { host: "sample", oldSessions: 2, serviceBudget: 14.5 * gib,
      service: { anon: 6 * gib, current: 23 * gib, max: 26 * gib },
      slice: { anon: gib, current: 2 * gib, max: 13 * gib } },
  });
  expect(report).toContain("Memory on sample");
  expect(report).toContain("6.0 GB anonymous, 23.0 GB including cache");
  expect(report).toContain("Agent trees still in the service  2");
  expect(report).toContain("14.5 GB");
});
