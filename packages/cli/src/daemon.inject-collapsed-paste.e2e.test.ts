import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { injectViaTmux } from "./daemon.js";
import { TmuxDeliveryJournal, TmuxDeliveryUncertainError } from "./tmuxDeliveryJournal.js";
import { shellQuote, spawnHarness, waitFor } from "./test-helpers/messagingHarness.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

// The delivery echo ledger these deliveries record into lives in CODECAST_DIR.
const codecastDir = isolateCodecastDir();

afterAll(() => codecastDir.restore());
afterAll(killIsolatedTmuxServer);

test.skipIf(!Bun.which("tmux")).each([
  ["fresh", "claude"], ["retry", "claude"], ["fresh", "codex"], ["retry", "codex"],
] as const)("%s %s collapsed paste submits once and frees the next message", async (mode, agent) => {
  const cwd = mkdtempSync(join(tmpdir(), "codecast-collapsed-paste-"));
  const statePath = join(cwd, "state.json");
  const fixture = fileURLToPath(new URL("./test-helpers/codexQueuedTui.ts", import.meta.url));
  const pane = spawnHarness({ cwd, jsonlPath: statePath,
    command: `exec bun ${[fixture, statePath, join(cwd, "finish"), `${agent}-collapsed`].map(shellQuote).join(" ")}` });
  const target = `${pane.tmuxSession}:0.0`;
  const path = join(cwd, "delivery.sqlite");
  const journal = new TmuxDeliveryJournal(path);
  const delivery = { messageId: "collapsed-report", conversationId: "fixture-collapsed-report" };
  const payload = `<session-message from="worker">${"Verified the release and its regression tests. ".repeat(25)}</session-message>`;
  const state = () => JSON.parse(readFileSync(statePath, "utf8"));
  // A loaded machine can draw a paste later than one look at the prompt waits for. The message is then held and looked at
  // again, never pasted a second time, as the daemon does with it.
  const deliver = async (...args: Parameters<typeof injectViaTmux>) => {
    for (let looks = 1; ; looks++) {
      try {
        return await injectViaTmux(...args);
      } catch (error) {
        if (!(error instanceof TmuxDeliveryUncertainError) || looks === 20) throw error;
        await Bun.sleep(250);
      }
    }
  };
  try {
    await waitFor(() => pane.capturePane().includes(agent === "claude" ? "shift+tab" : "Ask Codex"));
    if (mode === "retry") {
      const crashFixture = fileURLToPath(new URL("./test-helpers/crashAfterTmuxPaste.ts", import.meta.url));
      const crashed = Bun.spawn([process.execPath, crashFixture, target, path, delivery.messageId, delivery.conversationId, payload], {
        env: { ...process.env }, stdout: "pipe", stderr: "pipe",
      });
      const error = await new Response(crashed.stderr).text();
      expect({ code: await crashed.exited, error }).toEqual({ code: 86, error: "" });
      await waitFor(() => pane.capturePane().includes(agent === "claude" ? "[Pasted text #98]" : "[Pasted Content"));
      expect(journal.get(delivery.messageId)?.phase).toBe("paste");
    }
    await deliver(target, payload, agent, { delivery, journal, gateBudgetMs: loadScaledMs(1_500) });
    expect(state().queued).toEqual(["Existing worker report.", payload]);
    expect(journal.get(delivery.messageId)?.phase).toBe("verified");
    await deliver(target, payload, agent, { delivery, journal });
    await deliver(target, "Next message", agent, { delivery: { ...delivery, messageId: "next" }, journal });
    expect(state().queued).toEqual(["Existing worker report.", payload, "Next message"]);
    expect(state().interrupts).toBe(0);
  } finally {
    journal.close();
    pane.tearDown();
    rmSync(cwd, { recursive: true, force: true });
  }
}, 60_000);
