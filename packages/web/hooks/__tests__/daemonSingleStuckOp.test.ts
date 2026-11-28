import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { computeDaemonHealth } from "../useDaemonHealth";
import { describeDaemonHealth } from "../../lib/daemonHealthCopy";

// ct-103129: the header showed "syncing · 1 operation" for five minutes and
// promised it would clear on its own; clicking the pill copied `cast status`.
const NOW = 1_000_000_000_000;

describe("a single sync op that never completes", () => {
  // One op is the whole backlog. Its age is the queue's age, so a "success"
  // elsewhere cannot mean this op is moving: it is stuck.
  const input = {
    daemon_last_seen: NOW - 5_000,
    daemon_pending_sync_count: 1,
    daemon_pending_sync_messages: 0,
    daemon_pending_sync_conversations: 0,
    daemon_oldest_pending_ms: 5 * 60_000,
    daemon_sync_no_progress_ms: 10_000,
  };

  it("reads as stalled, not syncing", () => {
    expect(computeDaemonHealth(input, NOW).kind).toBe("sync_stalled");
  });

  it("does not promise the stuck op clears on its own", () => {
    const view = describeDaemonHealth(computeDaemonHealth(input, NOW));
    expect(view?.label.startsWith("syncing")).toBe(false);
    expect(view?.detail ?? "").not.toContain("clears on its own");
  });

  it("clicking the alert pill does not copy a terminal command", () => {
    const src = readFileSync(join(import.meta.dir, "../../components/DaemonStatusChip.tsx"), "utf8");
    const pill = src.match(/<TopbarChip[\s\S]*?data-daemon-pill="pill"[\s\S]*?>/)?.[0] ?? "";
    expect(pill).not.toBe("");
    expect(pill).not.toContain("copyToClipboard");
    const handler = pill.match(/onClick=\{(\w+)\}/)?.[1];
    if (!handler) return;
    const body = src.match(new RegExp(`const ${handler} = [\\s\\S]*?\\n  \\};`))?.[0] ?? "";
    expect(body).not.toContain("copyToClipboard");
  });
});
