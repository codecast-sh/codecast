import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeliveryEchoLedger } from "./deliveryEchoLedger.js";
import { setForcedPastDialog, userRetriedAt } from "./pendingPromptHold.js";
import { prepareTmuxDelivery, TmuxDeliveryJournal } from "./tmuxDeliveryJournal.js";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture.js";

const dirs: string[] = [];
const journals: TmuxDeliveryJournal[] = [];
const ledgers: DeliveryEchoLedger[] = [];

afterEach(() => {
  for (const j of journals.splice(0)) j.close();
  for (const l of ledgers.splice(0)) l.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  cleanupFixtures();
});

function tempStores() {
  const dir = mkdtempSync(join(tmpdir(), "user-retry-"));
  dirs.push(dir);
  const journal = new TmuxDeliveryJournal(join(dir, "tmux.sqlite"));
  const echoes = new DeliveryEchoLedger(join(dir, "echoes.sqlite"));
  journals.push(journal);
  ledgers.push(echoes);
  return { journal, echoes };
}

const paneQuery = async () => ({ stdout: "100|/sock|%1|200|300|0" });

beforeAll(() => {
  // Warm the shared daemon.ts transpilation once outside per-test timeouts.
  fixture();
  cleanupFixtures();
}, 60_000);

describe("explicit human resend of an unconfirmed tmux message", () => {
  test("setForcedPastDialog records and exposes user_retried_at", () => {
    setForcedPastDialog("m-retry", false, { created_at: 1000, user_retried_at: 2500 });
    expect(userRetriedAt("m-retry")).toBe(2500);
    setForcedPastDialog("m-retry", false, { created_at: 1000 });
    expect(userRetriedAt("m-retry")).toBeUndefined();
  });

  test("re-pastes inside the settle window when the transcript holds no echo", async () => {
    const f = fixture();
    f.state.menu = null;
    const { journal, echoes } = tempStores();
    const delivery = { messageId: "msg-photos", conversationId: "conv" };
    f.hooks.prepare = () => prepareTmuxDelivery("target:0.0", delivery, paneQuery, async () => false, journal, { settleMs: 120_000 });

    // Initial paste succeeds and advances receipt to "verified".
    await f.injectViaTmux("target:0.0", "send the 5 photos", "claude", { delivery, journal, echoes, receiptSettleMs: 120_000 });
    expect(f.bodies).toEqual(["send the 5 photos"]);
    const firstReceipt = journal.get(delivery.messageId);
    expect(firstReceipt?.phase).toBe("verified");

    // Without userRetriedAt inside the settle window, a duplicate attempt is a no-op.
    await f.injectViaTmux("target:0.0", "send the 5 photos", "claude", { delivery, journal, echoes, receiptSettleMs: 120_000 });
    expect(f.bodies).toEqual(["send the 5 photos"]);

    // Person clicks Resend (userRetriedAt > pasteAt) while Claude is busy on "go"
    // and the transcript does NOT hold the echo: the stale verified receipt is
    // released and the message is pasted again.
    f.state.history = "\ngo";
    await f.injectViaTmux("target:0.0", "send the 5 photos", "claude", {
      delivery,
      journal,
      echoes,
      receiptSettleMs: 120_000,
      userRetriedAt: (firstReceipt?.pasteAt ?? Date.now()) + 1000,
      readTranscript: async () => JSON.stringify({ type: "user", uuid: "u-go", timestamp: new Date().toISOString(), message: { role: "user", content: "go" } }) + "\n",
    });
    expect(f.bodies).toEqual(["send the 5 photos", "send the 5 photos"]);
  }, 30_000); // first fixture() call transpiles daemon.ts

  test("does not duplicate when the transcript already holds the echo", async () => {
    const f = fixture();
    f.state.menu = null;
    const { journal, echoes } = tempStores();
    const delivery = { messageId: "msg-echoed", conversationId: "conv" };
    f.hooks.prepare = () => prepareTmuxDelivery("target:0.0", delivery, paneQuery, async () => false, journal, { settleMs: 120_000 });

    await f.injectViaTmux("target:0.0", "send the 5 photos", "claude", { delivery, journal, echoes, receiptSettleMs: 120_000 });
    expect(f.bodies).toEqual(["send the 5 photos"]);
    const firstReceipt = journal.get(delivery.messageId);

    const echoTs = new Date((firstReceipt?.pasteAt ?? Date.now()) + 500).toISOString();
    await f.injectViaTmux("target:0.0", "send the 5 photos", "claude", {
      delivery,
      journal,
      echoes,
      receiptSettleMs: 120_000,
      userRetriedAt: (firstReceipt?.pasteAt ?? Date.now()) + 1000,
      readTranscript: async () => JSON.stringify({ type: "user", uuid: "u-photos", timestamp: echoTs, message: { role: "user", content: "send the 5 photos" } }) + "\n",
    });
    expect(f.bodies).toEqual(["send the 5 photos"]);
    expect(echoes.echoed(delivery.messageId)).toBe(true);
  }, 15_000);
});
