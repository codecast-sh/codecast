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

  test("honors each server user_retried_at stamp at most once even when the server clock runs ahead", async () => {
    const f = fixture();
    f.state.menu = null;
    const { journal, echoes } = tempStores();
    const delivery = { messageId: "msg-skew", conversationId: "conv" };
    f.hooks.prepare = () => prepareTmuxDelivery("target:0.0", delivery, paneQuery, async () => false, journal, { settleMs: 120_000 });

    await f.injectViaTmux("target:0.0", "clock skew payload", "claude", { delivery, journal, echoes, receiptSettleMs: 120_000 });
    expect(f.bodies).toEqual(["clock skew payload"]);

    // Server clock is 20s ahead of this machine's local clock.
    const skewedStamp = Date.now() + 20_000;
    const emptyTranscript = async () => "";
    for (let i = 0; i < 3; i++) {
      f.state.history = "\nother";
      await f.injectViaTmux("target:0.0", "clock skew payload", "claude", {
        delivery,
        journal,
        echoes,
        receiptSettleMs: 120_000,
        userRetriedAt: skewedStamp,
        readTranscript: emptyTranscript,
      });
    }
    // Three passes with the same future retry stamp produce ONE re-paste, not three.
    expect(f.bodies).toEqual(["clock skew payload", "clock skew payload"]);

    // A second distinct Resend click (strictly newer server stamp) IS honored once.
    f.state.history = "\nother2";
    await f.injectViaTmux("target:0.0", "clock skew payload", "claude", {
      delivery,
      journal,
      echoes,
      receiptSettleMs: 120_000,
      userRetriedAt: skewedStamp + 5_000,
      readTranscript: emptyTranscript,
    });
    expect(f.bodies).toEqual(["clock skew payload", "clock skew payload", "clock skew payload"]);
  }, 15_000);

  test("honors user_retried_at at most once when this machine starts with no receipt", async () => {
    const f = fixture();
    f.state.menu = null;
    const { journal, echoes } = tempStores();
    const delivery = { messageId: "msg-no-receipt", conversationId: "conv" };
    f.hooks.prepare = () => prepareTmuxDelivery("target:0.0", delivery, paneQuery, async () => false, journal, { settleMs: 120_000 });

    const stamp = Date.now() - 5_000;
    const emptyTranscript = async () => "";
    for (let i = 0; i < 3; i++) {
      f.state.history = `\npass-${i}`;
      await f.injectViaTmux("target:0.0", "moved machine payload", "claude", {
        delivery,
        journal,
        echoes,
        receiptSettleMs: 120_000,
        userRetriedAt: stamp,
        readTranscript: emptyTranscript,
      });
    }
    // Empty journal + 5s-old stamp: three passes produce ONE paste, not two.
    expect(f.bodies).toEqual(["moved machine payload"]);
  }, 15_000);
});

describe("open-question menu answers settle explicitly", () => {
  test("free-text answer to an open question with a write-in row settles delivered without blocking the pane lock", async () => {
    const f = fixture("tmux", true, null, true);
    const { journal, echoes } = tempStores();
    // Make updateMessageStatus hang forever: settleMenuAnswer must NOT await it while the pane lock is held.
    let statusCalled: any = null;
    f.deps.syncService.updateMessageStatus = (args: any) => { statusCalled = args; return new Promise(() => {}); };
    // Antigravity question menu with a write-in row ("3. Write-in...")
    f.state.menu = "Which color?\n❯ 1. Red\n  2. Blue\n  3. Write-in...\nEnter to select · Esc to cancel";
    const delivery = { messageId: "msg-writein", conversationId: "conv" };
    // Simulate Antigravity opening its write-in field on key "3" (identified by `enter Submit · esc Back`)
    f.hooks.input = (event: string) => {
      if (event === "3") f.state.menu = "Which color?\n  3. Write-in...\n  Your answer:\nenter Submit · esc Back";
      if (event === "Enter" && f.state.menu?.includes("enter Submit")) f.state.menu = null;
    };

    await f.injectViaTmux("target:0.0", "use a mix of both please", "antigravity", { delivery, journal, echoes });
    expect(f.events).toContain("3");
    expect(f.events).toContain("paste");
    expect(statusCalled).toMatchObject({ messageId: "msg-writein", status: "delivered" });
  }, 15_000);

  test("plain-text answer that declines a Claude AskUserQuestion menu registers echo and does not eagerly mark delivered", async () => {
    const f = fixture("tmux", true, null, true);
    const { journal, echoes } = tempStores();
    // Claude AskUserQuestion menu ("Type something." synthetic row marks it as AUQ)
    f.state.menu = "Which color?\n❯ 1. Red\n  2. Blue\n  3. Type something.\nEnter to select · Esc to cancel";
    const delivery = { messageId: "msg-decline", conversationId: "conv" };
    // Pressing Escape dismisses the menu back to the composer prompt
    f.hooks.input = (event: string) => {
      if (event === "Escape") f.state.menu = null;
    };

    await f.injectViaTmux("target:0.0", "use a mix of both please", "claude", { delivery, journal, echoes });
    expect(f.events).toContain("Escape");
    expect(f.bodies).toContain("use a mix of both please");
    // Must NOT eagerly write "delivered": if Enter failed to submit, the row must stay unconfirmed until the echo settles it.
    expect(f.statuses.some((s: any) => s.messageId === "msg-decline" && s.status === "delivered")).toBe(false);
    const [stamped] = echoes.stamp("conv", [{ role: "user", content: "use a mix of both please", timestamp: Date.now(), messageUuid: "u-decline" }]);
    expect(stamped.deliveryIds).toEqual(["msg-decline"]);
  }, 15_000);

  test("poll-envelope free-text decline settles delivered explicitly", async () => {
    const f = fixture("tmux", true, null, true);
    const { journal, echoes } = tempStores();
    f.state.menu = "Which color?\n❯ 1. Red\n  2. Blue\n  3. Type something.\nEnter to select · Esc to cancel";
    const delivery = { messageId: "msg-poll-decline", conversationId: "conv" };
    f.hooks.input = (event: string) => {
      if (event === "Escape") f.state.menu = null;
    };

    await f.injectViaTmux("target:0.0", JSON.stringify({ __cc_poll: true, text: "use a mix of both please" }), "claude", { delivery, journal, echoes });
    expect(f.events).toContain("Escape");
    expect(f.bodies).toContain("use a mix of both please");
    expect(f.statuses.some((s: any) => s.messageId === "msg-poll-decline" && s.status === "delivered")).toBe(true);
  }, 15_000);
});
