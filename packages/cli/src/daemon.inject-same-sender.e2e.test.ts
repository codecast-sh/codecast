// A message left unsent at a real Claude Code prompt, then a different message
// from the same sender. The two frames open alike up to the delivery id, so
// the second used to be read as already at the prompt: Enter submitted the
// first, and the second was logged as delivered without being typed.
import { killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatSessionMessage, stampDeliveryId } from "@codecast/shared/contracts";
import { injectViaTmux } from "./daemon.js";
import { DeliveryEchoLedger } from "./deliveryEchoLedger.js";
import { TmuxDeliveryJournal } from "./tmuxDeliveryJournal.js";
import { tmuxRun } from "./tmux.js";
import { hasBinary, spawnClientPane, startFakeModelEndpoint, waitFor } from "./test-helpers/messagingHarness.js";

describe.skipIf(!hasBinary("tmux") || !hasBinary("claude"))("a new message over another one left at the prompt", () => {
  afterAll(killIsolatedTmuxServer);

  test.each([["the same sender", "sender-a"], ["another sender", "sender-b"]])("is typed and reaches the agent when the draft is from %s", async (_name, draftSender) => {
    const dir = mkdtempSync(join(tmpdir(), "same-sender-"));
    const echoes = new DeliveryEchoLedger(join(dir, "echoes.sqlite"));
    const journal = new TmuxDeliveryJournal(join(dir, "journal.sqlite"));
    const endpoint = await startFakeModelEndpoint();
    endpoint.reject();
    const pane = spawnClientPane("claude", { endpointUrl: endpoint.url });
    try {
      await waitFor(() => /❯/.test(pane.capture()), { timeoutMs: 60_000, label: "claude prompt" });
      tmuxRun(["set-option", "-t", pane.target, "@codecast_session_id", pane.sessionId()!]);
      const draft = stampDeliveryId(formatSessionMessage(draftSender, "first: stop the build"), "delivery-1");
      const next = stampDeliveryId(formatSessionMessage("sender-a", "second: start the deploy"), "delivery-2");
      // The earlier attempt's text reached the prompt and its Enter did not.
      for (const [i, line] of draft.split("\n").entries()) {
        if (i) tmuxRun(["send-keys", "-t", pane.target, "M-Enter"]);
        tmuxRun(["send-keys", "-t", pane.target, "-l", line]);
      }
      await waitFor(() => pane.capture().includes("</session-message>"), { timeoutMs: 15_000, label: "the draft at the prompt" });

      await injectViaTmux(pane.target, next, "claude", { delivery: { messageId: "delivery-2", conversationId: "conversation" }, journal, echoes });
      await waitFor(() => pane.userMessages().length > 0, { timeoutMs: 30_000, label: "a user turn" });
      await new Promise((r) => setTimeout(r, 1500));

      const got = pane.userMessages().join("\n");
      expect({ draft: got.includes("stop the build"), next: got.includes("start the deploy") }).toEqual({ draft: false, next: true });
      expect(journal.get("delivery-2")?.phase).toBe("verified");
    } finally {
      pane.tearDown();
      endpoint.close();
      echoes.close();
      journal.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});
