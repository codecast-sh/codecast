import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { holdConversationForPrompt, isMachineSent, promptHoldRemainingMs, releasePromptHold, setPendingRedrive } from "./pendingPromptHold";
import { SdkQuestionOpenError } from "./claudeSdk/backend";
import { deliveryTimeoutMsFor } from "./tmuxPaste";
import { TmuxDeliveryExhaustedError } from "./tmuxDeliveryJournal";
import { stampDeliveryId } from "@codecast/shared/contracts";
import { parseDeliveryFailedNotice } from "@codecast/shared/contracts/deliveryFailed";
import { setKnownValuesForTest } from "./knownValueRedaction";
import { PromotionHoldError } from "./terminalHold";
import { unreachableTerminalOf } from "../../shared/contracts/deliveryHold";
import { createHibernationHarness } from "./test-helpers/hibernationHarness";
import { cleanupFixtures, poll, session, menu, cursorMenu, confirmation, rule, box, fixture } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

// An SDK session whose agent asked the person a question: a machine's message (no `human` on its row) is held, as a terminal dialog holds one. The backend's own decision is tested in claudeSdk/backend.test.ts.
function sdkSession(questionOpen: boolean) {
  const delivered: Array<{ id: string; machine?: boolean; forced?: boolean }> = [];
  const backend = {
    owns: () => true, specFor: () => ({}), sessionFor: () => undefined, isRunning: () => true,
    deliver: async (_conv: string, id: string, text: string, _uuid: string, from: { machine?: boolean; forced?: boolean }) => {
      if (questionOpen && from.machine && !from.forced && !text.includes("__cc_poll")) throw new SdkQuestionOpenError();
      return delivered.push({ id, ...from }) && "sent";
    },
  };
  return { backend, delivered };
}

describe("a machine's message and an open question on the SDK backend", () => {
  test("is held without a retry, a person's own message still goes in, and the question closing re-drives", async () => {
    const sdk = sdkSession(true);
    const f = fixture("tmux", true, sdk.backend);
    await f.scan([{ _id: "wake", content: session("pull request merged") }]);
    expect(f.events).toEqual(["hold:wake"]);
    expect(f.holds[0].holdReason).toBe("waiting for a human answer to the agent's question");
    expect(isMachineSent("wake")).toBe(false);
    expect(promptHoldRemainingMs("conv")).toBeGreaterThan(0);
    await f.scan([{ _id: "second", content: "cast send note" }]);
    expect(f.events).toEqual(["hold:wake"]);
    await f.scan([{ _id: "typed", content: "do it later", human: true }]);
    expect(sdk.delivered).toEqual([{ id: "typed", machine: false, forced: false }]);
    const redrive = { n: 0 };
    setPendingRedrive(() => { redrive.n++; });
    expect([releasePromptHold("conv"), redrive.n]).toEqual([true, 1]);
  });

  test("a poll answer and a forced message go through the hold", async () => {
    const sdk = sdkSession(true);
    const f = fixture("tmux", true, sdk.backend);
    holdConversationForPrompt("conv");
    await f.scan([{ _id: "pick", content: poll }, { _id: "force", content: "send anyway", delivery_force: true }]);
    expect(sdk.delivered.map((d) => d.id)).toEqual(["pick", "force"]);
    expect(sdk.delivered.map((d) => d.forced)).toEqual([false, true]);
  });

  test("a delivered machine message leaves nothing marked behind", async () => {
    const sdk = sdkSession(false);
    const f = fixture("tmux", true, sdk.backend);
    await f.scan([{ _id: "a", content: "one" }, { _id: "b", content: "two" }]);
    expect(sdk.delivered.map((d) => d.machine)).toEqual([true, true]);
    expect(["a", "b"].map(isMachineSent)).toEqual([false, false]);
  });
});

describe("machine prompt delivery safety", () => {
  test("skips the optional Codex update before delivering the original message", async () => {
    const f = fixture();
    f.state.menu = "Update available! 0.154.0 -> 0.155.1\n› 1. Update now (runs `bun install -g @openai/codex`)\n  2. Skip\n  3. Skip until next version\nPress enter to continue";
    f.hooks.input = (event: string) => {
      if (f.state.menu) {
        expect(event).toBe("Escape");
        f.state.menu = null;
      }
    };
    await expect(f.deliver("preserve the queued question")).resolves.toBe(true);
    expect(f.events[0]).toBe("Escape");
    expect(f.bodies).toEqual(["preserve the queued question"]);
  });

  // The seven panes of 2026-10-04: an armed automatic continue under a live
  // composer. A recovery "continue" must cancel the wait with one Escape and
  // then land, never press a second Escape (that opens Rewind).
  test("cancels Claude Code's armed limit wait with one Escape, then delivers", async () => {
    const f = fixture();
    f.state.menu = `${box()}\n  ⚠ Usage limit reached · limit resets Oct 5 at 3pm\n    Continuing automatically at Oct 5 at 3pm · esc to cancel · /usage-credits to continue now`;
    f.hooks.input = (event: string) => {
      if (event === "Escape") {
        expect(f.state.menu).not.toBeNull();
        f.state.menu = null;
      }
    };
    await expect(f.deliver("continue")).resolves.toBe(true);
    expect(f.events.filter((e: string) => e === "Escape")).toEqual(["Escape"]);
    expect(f.bodies).toEqual(["continue"]);
  });

  // jx7f403, 2026-11-11: the limit dialog closed on the first Escape, but the
  // next capture still showed it, so the corrective pressed twice more 0.5s
  // apart. Those Escapes landed on an empty composer and opened Rewind, which
  // then held every message. A modal gets one Escape; after it, wait for the
  // repaint.
  test("dismisses the limit dialog with one Escape even when the repaint lags", async () => {
    const f = fixture();
    const dialog = [
      "  ⎿  You've hit your weekly limit · resets Nov 16 at 1pm (America/New_York)",
      "▔".repeat(120),
      "   What do you want to do?",
      "   ❯ 1. Stop and wait for limit to reset",
      "     2. Wait here, then continue automatically at Nov 16 at 1pm",
      "     3. Switch to usage credits",
      "   Enter to confirm · Esc to cancel",
    ].join("\n");
    f.state.menu = dialog;
    let staleCaptures = 0;
    f.hooks.capture = () => { if (staleCaptures > 0 && --staleCaptures === 0) f.state.menu = null; };
    f.hooks.input = (event: string) => {
      if (event === "Escape" && staleCaptures === 0) staleCaptures = 3;
    };
    await expect(f.deliver("continue")).resolves.toBe(true);
    expect(f.events.filter((e: string) => e === "Escape")).toEqual(["Escape"]);
    expect(f.bodies).toEqual(["continue"]);
  });

  describe("the other-account dialog settle at the delivery site", () => {
    function watched() {
      const f = fixture();
      f.state.menu = null;
      const order: string[] = [];
      f.hooks.settled = (_target: string, skip: boolean) => { order.push(`settle:${skip}`); };
      f.hooks.input = () => { order.push("input"); };
      f.hooks.exec = async (args: string[]) => { if (args[0] === "capture-pane" && args.includes("-80")) order.push("capture-80"); };
      return { f, order };
    }

    test("a Claude delivery settles once, before the menu capture and before any input", async () => {
      const { f, order } = watched();
      await f.injectViaTmux("target:0.0", "continue", "claude");
      const settle = order.indexOf("settle:false");
      expect(order.filter((e) => e.startsWith("settle"))).toEqual(["settle:false"]);
      const firstInput = order.indexOf("input");
      expect(settle).toBeGreaterThanOrEqual(0);
      expect(settle).toBeLessThan(firstInput);
      expect(order.slice(settle, firstInput)).toContain("capture-80");
    });

    test("a person's send anyway skips the answer, and another client is never settled", async () => {
      const forced = watched();
      forced.f.deps.setForcedPastDialog("m1", true);
      await forced.f.injectViaTmux("target:0.0", "continue", "claude", { delivery: { messageId: "m1", conversationId: "conv" } });
      expect(forced.order.filter((e) => e.startsWith("settle"))).toEqual(["settle:true"]);
      const other = watched();
      await other.f.injectViaTmux("target:0.0", "continue", "codex");
      expect(other.order.filter((e) => e.startsWith("settle"))).toEqual([]);
    });
  });

  test("a timed-out waiter does not steal the active terminal writer's lock", async () => {
    const f = fixture();
    const active = new Promise<void>(() => {});
    f.deps.tmuxTargetLocks.set("target", active);
    await expect(f.injectViaTmux("target:0.0", "continue", "claude")).rejects.toThrow("earlier delivery still owns");
    expect(f.deps.tmuxTargetLocks.get("target")).toBe(active);
    expect(f.events).toEqual([]);
  });

  test("waiting for input confirmation does not exhaust the retry budget", async () => {
    const f = fixture();
    const calls: unknown[][] = [];
    f.deps.syncService.retryMessage = async (...args: unknown[]) => { calls.push(args); };
    f.scheduleMessageRetry("update", 10, "conv", "continue", "waiting for terminal input confirmation");
    expect(f.statuses).toEqual([]);
    expect(f.timers[0].ms).toBe(5000);
    await f.timers[0].fn();
    expect(calls).toEqual([["update", { holdReason: "waiting for terminal input confirmation" }]]);
  });

  test.each([10, 12, 100])("retry %s keeps the original message eligible for delivery", async retryCount => {
    const f = fixture();
    f.state.menu = null;
    f.scheduleMessageRetry("update", retryCount, "conv", "continue");
    expect(f.statuses).toEqual([]);
    expect(f.timers[0].ms).toBe(300000);
    await f.scan([{ _id: "update", content: "continue", retry_count: retryCount } as any]);
    expect(f.bodies).toEqual([]);
    await f.timers[0].fn();
    expect(f.events).toEqual(["retry:update"]);
    await f.scan([{ _id: "update", content: "continue", retry_count: retryCount + 1 } as any]);
    expect(f.bodies).toEqual(["continue"]);
    expect(f.statuses.some((row: any) => row.status === "undeliverable")).toBe(false);
  });

  test("a held message's retry can be fired before its wait (a sign-in passed), and leaves no timer behind", async () => {
    const f = fixture();
    const calls: unknown[][] = [];
    f.deps.syncService.retryMessage = async (...args: unknown[]) => { calls.push(args); };
    f.scheduleMessageRetry("update", 3, "conv", "continue", "waiting for a Codex sign-in", 60_000);
    expect(f.timers[0].ms).toBe(60_000);
    expect(f.deps.messageRetryTimers.get("update").conversationId).toBe("conv");
    f.deps.messageRetryTimers.get("update").fire();
    for (let i = 0; i < 20 && calls.length === 0; i++) await Promise.resolve();
    expect(calls).toEqual([["update", { holdReason: "waiting for a Codex sign-in" }]]);
    expect(f.deps.messageRetryTimers.has("update")).toBe(false);
  });

  test("a failed retry write schedules another attempt", async () => {
    const f = fixture();
    f.deps.syncService.retryMessage = async () => { throw new Error("connection lost"); };
    f.scheduleMessageRetry("update", 10, "conv", "continue");
    await f.timers[0].fn();
    expect(f.timers).toHaveLength(2);
    expect(f.timers[1].ms).toBe(300000);
    expect(f.deps.messageRetryTimers.has("update")).toBe(true);
    expect(f.statuses).toEqual([]);
  });

  test("a deleted message retires its retry timer", async () => {
    const f = fixture();
    f.deps.syncService.retryMessage = async () => { throw new Error("Message not found"); };
    f.scheduleMessageRetry("update", 10, "conv", "continue");
    await f.timers[0].fn();
    expect(f.timers).toHaveLength(1);
    expect(f.deps.messageRetryTimers.has("update")).toBe(false);
  });

  test.each([true, false])("a held delivery preserves observed agent status (cached=%s)", async cached => {
    const f = fixture("tmux", cached);
    const statuses: string[] = [];
    f.deps.syncService.updateSessionAgentStatus = async (_id: string, status: string) => { statuses.push(status); };
    await f.scan([{ _id: "update", content: session("continue") }]);
    expect(statuses).toEqual([]);
    expect(f.bodies).toEqual([]);
  });

  test("fixture resolves a one-second delivery sleep while retry timers stay controlled", async () => {
    const f = fixture();
    const start = f.clock.now;
    f.scheduleMessageRetry("update", 0, "conv", session("context"));
    await new Promise<void>(resolve => f.deps.setTimeout(resolve, 1000));
    expect(f.clock.now).toBe(start + 1000);
    expect(f.events).toEqual([]);
    expect(f.timers).toHaveLength(1);
    expect(f.timers[0].ms).toBe(1000);
    await f.timers[0].fn();
    expect(f.events).toEqual(["retry:update"]);
  });

  test("fixture bounds a zero-delay microtask spin", async () => {
    const f = fixture();
    const spin = async () => {
      while (true) await new Promise<void>(resolve => f.deps.setTimeout(resolve, 0));
    };
    await expect(spin()).rejects.toThrow("fixture step cap exceeded");
  });

  for (const format of [session]) {
    for (const body of ["Do not Deploy yet", "yes", "deny", poll]) {
      test(`${format.name}: ${body} preserves content and both prompt caches`, async () => {
        const f = fixture();
        const content = format(body);
        await expect(f.deliver(content)).rejects.toThrow("terminal is waiting for a human answer");
        expect(f.events).toEqual([]);
        expect(f.pendingInteractivePrompts.get("sid")).toBe(f.prompt);
        expect(f.lastEmittedSyntheticPrompt.get("sid")).toBe("card-1");
        expect(f.closed).toEqual([]);
        f.state.menu = null;
        await expect(f.deliver(content)).resolves.toBe(true);
        expect(f.bodies).toEqual([content]);
        expect(f.pendingInteractivePrompts.get("sid")).toBe(f.prompt);
      });
    }
  }

  test.each([menu, cursorMenu, confirmation])("tmux blocks a real menu before Escape, drain, paste or Enter: %s", async pane => {
    const f = fixture();
    f.state.menu = pane;
    await expect(f.injectViaTmux("target:0.0", session("yes"))).rejects.toThrow("human answer");
    expect(f.events).toEqual([]);
  });

  for (const format of [session]) {
    test.each([menu, confirmation])(`${format.name}: full literal dialog inside the composer submits once`, async literal => {
      const f = fixture();
      f.state.menu = null;
      const content = format(`Observed output:\n${literal}\nThis is quoted evidence, not an answer.`);
      await expect(f.deliver(content)).resolves.toBe(true);
      expect(f.bodies).toEqual([content]);
      expect(f.events.filter((event: string) => event === "Enter")).toHaveLength(1);
      expect(f.pendingInteractivePrompts.get("sid")).toBe(f.prompt);
    });
  }

  test.each([
    '    Explanation: the help text says "? for shortcuts".',
    '    Example input looks like ❯ ready, but this option has not been answered.',
    '    The running view says "esc to interrupt"; this is still a choice.',
  ])("a real menu still blocks when its explanation quotes composer text: %s", async explanation => {
    const f = fixture();
    f.state.menu = menu.replace("Enter to select", `${explanation}\nEnter to select`);
    await expect(f.deliver(session("context only"))).rejects.toThrow("human answer");
    expect(f.events).toEqual([]);
  });

  test.each([menu, confirmation])("long session message retains composer opening when quoting a dialog near its tail: %s", async literal => {
    const f = fixture();
    f.state.menu = null;
    const body = `${Array.from({ length: 160 }, (_, i) => `Evidence line ${i}`).join("\n")}\n${literal}`;
    const content = session(body);
    expect(new TextEncoder().encode(body).byteLength).toBeLessThan(8192);
    await expect(f.deliver(content)).resolves.toBe(true);
    expect(f.bodies).toEqual([content]);
    expect(f.events.filter((event: string) => event === "Enter")).toHaveLength(1);
    expect(f.captureSizes.some((size: number) => size > 160)).toBe(true);
  });

  test("machine structural option does not change default parser behavior", () => {
    const f = fixture();
    const quoted = menu.replace("Enter to select", '    Explanation: "? for shortcuts" is quoted.\nEnter to select');
    expect(f.parseInteractivePrompt(quoted)).toBeNull();
    expect(f.parseInteractivePrompt(quoted, true)?.options.map((option: { label: string }) => option.label)).toEqual(["Deploy", "Deny"]);
    expect(f.parseInteractivePrompt(`${menu}\n${box()}`, true)).toBeNull();
  });

  test("human typed option and a card click press the same key", async () => {
    const cardClick = JSON.stringify({ __cc_poll: true, keys: ["1"], display: "Deploy" });
    for (const answer of ["Deploy", "1", cardClick]) {
      const f = fixture();
      await expect(f.deliver(answer, "answer")).resolves.toBe(true);
      expect(f.events).toEqual(["1"]);
      expect(f.state.menu).toBeNull();
      expect(f.pendingInteractivePrompts.has("sid")).toBe(false);
      expect(f.closed).toHaveLength(1);
    }
  });

  test.each(["yes", "no"])("human confirmation is preserved: %s", async answer => {
    const f = fixture();
    f.prompt.isConfirmation = true;
    f.state.menu = confirmation;
    await expect(f.deliver(answer)).resolves.toBe(true);
    expect(f.events).toEqual([answer === "yes" ? "Enter" : "Escape"]);
    expect(f.closed).toHaveLength(1);
  });

  test("unrelated web decisions and historical menu prose do not hold a fresh composer", async () => {
    const f = fixture();
    f.state.menu = null;
    f.state.history = menu;
    await expect(f.deliver(session("new evidence"))).resolves.toBe(true);
    expect(f.bodies).toEqual([session("new evidence")]);
    expect(f.closed).toHaveLength(0);
  });

  test("ordinary human prose and slash input retain their exact body", async () => {
    for (const body of ["Please continue the investigation", "/compact"]) {
      const f = fixture();
      f.state.menu = null;
      f.pendingInteractivePrompts.clear();
      await expect(f.deliver(body)).resolves.toBe(true);
      expect(f.bodies).toEqual([body]);
    }
  });

  test("a busy ready composer still receives normal machine delivery without interrupting", async () => {
    const f = fixture();
    f.state.menu = null;
    f.state.busy = true;
    await expect(f.deliver(session("new context"))).resolves.toBe(true);
    expect(f.bodies).toEqual([session("new context")]);
    expect(f.events).not.toContain("Escape");
  });

  // jx7ey2y, 2026-11-20: the web's "/model opus" was typed into the turn a
  // resumed session's "continue" had started. Claude Code queued it and never
  // ran it, so the session stayed on Fable and every resume relaunched it there.
  describe("a slash command sent mid-turn", () => {
    const queue = [{ _id: "model", content: "/model opus" }, { _id: "next", content: "continue" }];
    const midTurn = () => {
      const f = fixture();
      f.state.menu = null;
      f.pendingInteractivePrompts.clear();
      f.state.busy = true;
      return f;
    };

    test("waits out the turn, then goes in ahead of the message queued behind it", async () => {
      const f = midTurn();
      await f.scan(queue);
      // Nothing typed. The command is held with its reason, without spending a retry.
      expect(f.bodies).toEqual([]);
      expect(f.state.composer).toBe("");
      expect(f.events).toEqual(["hold:model"]);
      expect(f.holds).toEqual([{ id: "model", holdReason: f.MID_TURN_COMMAND_HOLD_REASON }]);
      expect(f.timers.filter((t: { ms: number; cancelled: boolean }) => t.ms === 1000 && !t.cancelled)).toEqual([]);
      // While the turn runs the conversation is skipped, so "continue" stays behind it.
      await f.scan(queue);
      expect(f.bodies).toEqual([]);
      expect(f.events).toEqual(["hold:model"]);
      // The turn settles: the status write releases the hold and runs the scan again.
      let redriven = 0;
      setPendingRedrive(() => { redriven++; });
      f.state.busy = false;
      const status = createHibernationHarness();
      status.trackSessionPaneForTests("sid", "target", { status: "thinking" });
      status.sendAgentStatus({ updateSessionAgentStatus: async () => true }, "conv", "sid", "idle");
      expect(redriven).toBe(1);
      expect(promptHoldRemainingMs("conv")).toBe(0);
      await f.scan(queue);
      expect(f.bodies).toEqual(["/model opus", "continue"]);
    });

    test("is not held on an idle pane that only reads busy", async () => {
      // An idle compaction leaves the turn status line painted over the
      // composer's top rule (jx7aztd). That pane reads busy, but no turn runs
      // there, and a command held on it would wait for hours.
      const f = midTurn();
      f.state.busy = false;
      f.state.topRule = `✽─Jitterbugging… ───1──4──13${"─".repeat(40)}`;
      await f.scan([queue[0]]);
      expect(f.bodies).toEqual(["/model opus"]);
    });

    test("goes in mid-turn when the sender chose Send anyway", async () => {
      const f = midTurn();
      await f.scan([{ ...queue[0], delivery_force: true }]);
      expect(f.bodies).toEqual(["/model opus"]);
    });
  });

  for (const cached of [true, false]) test.each([
    menu,
    menu.replace("Enter to select", '    Explanation: "? for shortcuts" is quoted.\nEnter to select'),
    menu.replace("Enter to select", '    Explanation: "esc to interrupt" is quoted.\nEnter to select'),
  ])(`held update releases the legacy slot for a human answer and one retry (cached=${cached}): %s`, async pane => {
    const f = fixture("tmux", cached);
    f.state.menu = pane;
    const content = session("Do not Deploy yet");
    await f.scan([{ _id: "update", content }, { _id: "answer", content: poll }]);
    expect(f.state.menu).toBeNull();
    expect(f.bodies).toEqual([]);
    // The refused update is HELD (re-pended without spending a retry), the
    // human's answer is never held, and delivering it releases the hold.
    expect(f.events).toEqual(["hold:update", "Enter"]);
    expect(f.timers.filter((t: { ms: number; cancelled: boolean }) => t.ms === 1000 && !t.cancelled)).toEqual([]);
    expect(promptHoldRemainingMs("conv")).toBe(0);
    expect(f.deps.messagesInFlight.size).toBe(0);
    expect(f.deps.conversationDeliveryActive.size).toBe(0);
    expect(f.deps.tmuxTargetLocks.size).toBe(0);
    expect(f.deps.injectedMessageTs.has("update")).toBe(false);
    expect(f.statuses.filter((s: { status: string }) => s.status === "delivered" || s.status === "undeliverable")).toEqual([]);
    await f.scan([{ _id: "update", content }]);
    expect(f.bodies).toEqual([stampDeliveryId(content, "update")]);
    await f.scan([{ _id: "update", content }]);
    expect(f.bodies).toEqual([stampDeliveryId(content, "update")]);
  });

  test("a held conversation is skipped without touching the pane until the prompt closes", async () => {
    const f = fixture();
    const content = session("status update");
    await f.scan([{ _id: "held", content }]);
    expect(f.bodies).toEqual([]);
    expect(f.events).toEqual(["hold:held"]);
    expect(f.timers.filter((t: { ms: number; cancelled: boolean }) => t.ms === 1000 && !t.cancelled)).toEqual([]);
    expect(promptHoldRemainingMs("conv")).toBeGreaterThan(0);
    const captures = f.state.captures;
    await f.scan([{ _id: "held", content }]);
    expect(f.state.captures).toBe(captures);
    expect(f.events).toEqual(["hold:held"]);
    let redriven = 0;
    setPendingRedrive(() => { redriven++; });
    f.state.menu = null;
    expect(releasePromptHold("conv")).toBe(true);
    expect(redriven).toBe(1);
    await f.scan([{ _id: "held", content }]);
    expect(f.bodies).toEqual([stampDeliveryId(content, "held")]);
  });

  // jx78gaw (2026-10-10): a message held for a dialog nobody was shown sat
  // for days with no way to move it. The hold now carries the screen it was
  // decided on, and the person's Send anyway delivers it past the check.
  test("a hold carries the screen it was decided on, and Send anyway delivers past it", async () => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    f.state.menu = menu;
    await f.scan([{ _id: "held", content: "please continue" }]);
    expect(f.events).toEqual(["hold:held"]);
    expect(f.holds[0]?.holdScreen).toContain("❯ 1. Deploy");
    expect(promptHoldRemainingMs("conv")).toBeGreaterThan(0);
    // Past the check, the paste path clears the pane as it does any overlay:
    // Escape dismisses the dialog, then the message goes in.
    f.hooks.input = (event: string) => { if (event === "Escape") f.state.menu = null; };
    await f.scan([{ _id: "held", content: "please continue", delivery_force: true }]);
    expect(f.bodies).toEqual(["please continue"]);
    expect(f.events.filter((e: string) => e.startsWith("hold:"))).toEqual(["hold:held"]);
  });

  // jx783qs (2026-11-17): a pane the classifier could not read held its
  // session's messages for 11 hours under "waiting for terminal input
  // confirmation", which told the sender nothing. The hold now says the screen
  // is unreadable and carries it, so the sender can look and Send anyway.
  test("a screen the classifier cannot read is named and shown on the held message", async () => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    f.state.menu = "  a screen with no composer, no rule and no dialog footer\n  that no rule in the classifier knows";
    await f.scan([{ _id: "held", content: "please continue" }]);
    expect(f.bodies).toEqual([]);
    // The hold re-pends on its own timer, at the hold pace rather than the retry ladder.
    await f.timers.find((timer: { ms: number }) => timer.ms === 5000)!.fn();
    expect(f.holds[0]?.holdReason).toBe("the terminal shows a screen Codecast can't read");
    expect(f.holds[0]?.holdScreen).toContain("that no rule in the classifier knows");
    // Send anyway on that screen writes the message instead of holding it again.
    f.hooks.input = (event: string) => { if (event === "paste") f.state.menu = null; };
    await f.scan([{ _id: "held", content: "please continue", delivery_force: true }]);
    expect(f.bodies).toEqual(["please continue"]);
  });

  // A held delivery whose pane screen cannot be read used to be held for ever:
  // the unreadable-screen error was wrapped as an unverified-input hold and
  // rethrown before the pane-rebuild count ran, so nothing ever replaced the pane.
  test("a pane whose screen stays unreadable is rebuilt after the streak, not held for ever", async () => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    f.state.menu = "  a screen with no composer, no rule and no dialog footer\n  that no rule in the classifier knows";
    const resumes: unknown[][] = [];
    f.hooks.resume = (...args: unknown[]) => { resumes.push(args); return true; };
    // Each hold re-pends on its own timer; the scanner then takes the message again.
    const retry = async () => {
      await f.timers.find((timer: { ms: number; cancelled: boolean }) => timer.ms === 5000 && !timer.cancelled)!.fn();
      f.timers.length = 0;
      f.clock.now += 20_000;
    };
    for (let attempt = 1; attempt <= 4; attempt++) {
      await f.scan([{ _id: "held", content: "please continue" }]);
      await retry();
    }
    expect(f.killed).toEqual([]);
    expect(resumes).toEqual([]);
    await f.scan([{ _id: "held", content: "please continue" }]);
    expect(f.killed).toEqual(["target"]);
    expect(resumes).toHaveLength(1);
  });

  // A screen the daemon cannot read comes back after every rebuild, so each
  // streak restarted the session again: the restarts stop and a person looks.
  test("a pane that stays unreadable through its rebuilds is held, not restarted again", async () => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    const unreadable = "  a screen with no composer, no rule and no dialog footer\n  that no rule in the classifier knows";
    f.state.menu = unreadable;
    f.hooks.resume = () => true;
    const attempt = async (n: number) => {
      await f.scan([{ _id: `m${n}`, content: `please continue ${n}` }]);
      for (const timer of f.timers.splice(0)) if (timer.ms === 5000 && !timer.cancelled) await timer.fn();
      f.clock.now += 20_000;
    };
    for (let n = 1; n <= 15; n++) await attempt(n);
    expect(f.killed).toHaveLength(3);
    f.holds.length = 0;
    for (let n = 16; n <= 30; n++) await attempt(n);
    expect(f.killed).toHaveLength(3);
    expect(f.holds).toHaveLength(15);
    expect(f.holds.at(-1)?.holdReason).toBe("the terminal shows a screen Codecast can't read");
    expect(f.holds.at(-1)?.holdScreen).toContain("that no rule in the classifier knows");

    // A message that lands proves the pane works, so a later streak may rebuild it.
    f.state.menu = null;
    await attempt(31);
    expect(f.bodies).toEqual(["please continue 31"]);
    f.state.menu = unreadable;
    for (let n = 32; n <= 36; n++) await attempt(n);
    expect(f.killed).toHaveLength(4);
  });

  // The held screen syncs beside the message and goes to daemon.log, so a
  // Vault value the pane printed above the dialog is redacted like a transcript.
  test("the screen a hold carries is redacted", async () => {
    setKnownValuesForTest([{ value: "zz-held-value-77ab", name: "zz-held", vault: true }]);
    try {
      const f = fixture();
      f.pendingInteractivePrompts.clear();
      f.state.menu = `zz-held-value-77ab\n${menu}`;
      await f.scan([{ _id: "held", content: "please continue" }]);
      expect(f.holds[0]?.holdScreen).toContain("[redacted:known:zz-held]");
      expect(f.holds[0]?.holdScreen).not.toContain("zz-held-value-77ab");
    } finally {
      setKnownValuesForTest(null);
    }
  });

  // The pre-paste "injected" write and the hold's re-pend are parallel mutations; a write
  // landing second stranded the row "injected" with nothing pasted (2026-10-24).
  test("a hold re-pends only after the attempt's own injected write has landed", async () => {
    const f = fixture(), settle = () => new Promise((resolve) => setTimeout(resolve, 20));
    f.pendingInteractivePrompts.clear(); f.state.menu = menu;
    let land!: () => void;
    f.hooks.markWrite = () => new Promise<void>((resolve) => { land = () => { f.events.push("injected-landed"); resolve(); }; });
    await f.scan([{ _id: "held", content: "please continue" }]); await settle();
    expect(f.events).toEqual([]);
    land(); await settle();
    expect(f.events).toEqual(["injected-landed", "hold:held"]);
  });

  // Claude Code clears the screen as it boots, so a capture can land on a blank
  // pane. That is a redraw, not a dialog: it held 29 of 39 launches for 45s
  // behind "waiting for a human answer" (2026-09-24).
  test("a blank capture is a short retry, never a hold for a human answer", async () => {
    const f = fixture();
    f.state.menu = "";
    f.hooks.capture = () => { if (f.state.captures >= 1) f.state.menu = null; };
    await f.scan([{ _id: "blank", content: "please continue" }]);
    expect(f.events.filter((e: string) => e.startsWith("hold:"))).toEqual([]);
    expect(promptHoldRemainingMs("conv")).toBe(0);
  }, 30_000);

  // Claude Code 2.1.270's effort recommendation: an unnumbered select list
  // with no key hint footer (real capture, 2026-09-14). Its ❯ read as an idle
  // composer, so every delivery pasted into it and wrote the message again.
  const selectDialog = (onSecond = false) => [
    "─".repeat(80),
    " We recommend Opus 5 at medium effort",
    "",
    "   Opus 5 at medium effort is faster and uses fewer tokens. Run /effort to toggle.",
    "",
    `${onSecond ? "     " : "   ❯ "}Keep high`,
    `${onSecond ? "   ❯ " : "     "}Switch Opus 5 to medium effort`,
    "",
  ].join("\n");

  test("a human message waits behind an unnumbered select dialog instead of being pasted into it", async () => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    f.state.menu = selectDialog();
    await f.scan([{ _id: "typed", content: "please continue" }]);
    expect(f.bodies).toEqual([]);
    expect(f.events).toEqual(["hold:typed"]);
    expect(promptHoldRemainingMs("conv")).toBeGreaterThan(0);
    // The re-pended row re-fires the scan at once; the hold keeps it off the pane.
    const captures = f.state.captures;
    await f.scan([{ _id: "typed", content: "please continue" }]);
    expect(f.state.captures).toBe(captures);
    expect(f.events).toEqual(["hold:typed"]);
  });

  // The safeguards "Session paused" interstitial (2026-09-15). A typed
  // message and a cast send are the same paste to the pane, so the dialog
  // refuses and holds both; only a card answer moves its cursor.
  const sessionPaused = [
    " Session paused",
    "",
    "  Fable 5.1's safeguards flagged this message.",
    "",
    "  Details: `[cyber]`",
    "",
    "  ❯ 1. Switch to Opus 4.8",
    "    2. Edit prompt and retry with Fable 5.1",
    "",
    "✻ Waiting for API response · will retry in 2m 40s · check your network",
  ].join("\n");

  test.each([["typed", "please continue"], ["sent", session("please continue")]])("a %s message is held behind the safeguards interstitial, and a card answer goes through", async (_kind, content) => {
    const f = fixture();
    f.pendingInteractivePrompts.clear();
    f.state.menu = sessionPaused;
    await f.scan([{ _id: "msg", content }]);
    expect(f.bodies).toEqual([]);
    expect(f.events).toEqual(["hold:msg"]);
    expect(promptHoldRemainingMs("conv")).toBeGreaterThan(0);
    const captures = f.state.captures;
    await f.scan([{ _id: "msg", content }]);
    expect(f.state.captures).toBe(captures);
    expect(f.events).toEqual(["hold:msg"]);
    // The card answer is never held; it closes the dialog and releases the hold.
    f.pendingInteractivePrompts.set("sid", { ...f.prompt, options: [{ label: "Switch to Opus 4.8" }, { label: "Edit prompt and retry with Fable 5.1" }] });
    await f.scan([{ _id: "answer", content: poll }]);
    expect(f.state.menu).toBeNull();
    expect(promptHoldRemainingMs("conv")).toBe(0);
    await f.scan([{ _id: "msg", content }]);
    expect(f.bodies).toEqual([stampDeliveryId(content, "msg")]);
  });

  test("a card answer walks the highlight of an unnumbered select dialog, then confirms", async () => {
    const f = fixture();
    f.prompt.options = [{ label: "Keep high" }, { label: "Switch Opus 5 to medium effort" }];
    f.state.menu = selectDialog();
    // Digits do nothing in this widget; only the arrows move its highlight.
    f.hooks.input = (event: string) => { if (event === "Down" && f.state.menu) f.state.menu = selectDialog(true); };
    const answer = JSON.stringify({ __cc_poll: true, keys: ["2"], display: "Switch Opus 5 to medium effort" });
    await expect(f.deliver(answer, "answer")).resolves.toBe(true);
    expect(f.events).toEqual(["Down", "Enter"]);
    expect(f.state.menu).toBeNull();
    expect(f.closed).toHaveLength(1);
  });

  // Claude Code's "This session belongs to another account" (real capture):
  // the highlight starts on Exit.
  const otherAccount = (row: number) => {
    const lines = fs.readFileSync(path.join(import.meta.dir, "__fixtures__", "claude-panes", "resume-other-account.txt"), "utf8").split("\n");
    const first = lines.findIndex((line) => line.includes("Exit Claude Code"));
    return lines.map((line, i) => i < first || i > first + 2 ? line : (i === first + row ? "  ❯ " : "    ") + line.slice(4)).join("\n");
  };

  test("the other-account dialog's Copy answer presses Enter only on the Copy row", async () => {
    const f = fixture();
    let row = 0;
    const entered: number[] = [];
    f.state.menu = otherAccount(row);
    f.hooks.input = (event: string) => {
      if (event === "Enter") entered.push(row);
      if (event === "Down" && f.state.menu) f.state.menu = otherAccount(row = Math.min(2, row + 1));
    };
    await expect(f.deliver(JSON.stringify({ __cc_poll: true, keys: ["3"], display: "Copy to your current account and continue" }), "answer")).resolves.toBe(true);
    expect(f.events).toEqual(["Down", "Down", "Enter"]);
    expect(entered).toEqual([2]);
  });

  test("a bare Enter from an older card presses nothing on a list whose highlight was never placed", async () => {
    const f = fixture();
    f.state.menu = otherAccount(0);
    await f.deliver(JSON.stringify({ __cc_poll: true, keys: ["Enter"], display: "Continue (confirm)" }), "answer").catch(() => {});
    expect(f.events).toEqual([]);
  });

  test("historical menu above ready composer still rejects stale human poll keys", async () => {
    const f = fixture();
    f.state.menu = null;
    f.state.history = menu;
    await expect(f.deliver(poll, "stale-answer")).resolves.toBe(true);
    expect(f.events).toEqual([]);
    expect(f.bodies).toEqual([]);
  });

  test.each(["before Escape", "before paste", "before Enter"])("fresh tmux recheck blocks a newly opened menu %s", async stage => {
    const f = fixture();
    f.state.menu = null;
    if (stage === "before Escape") f.hooks.capture = () => { if (f.state.captures === 1) f.state.menu = menu; };
    // An idle claude composer is typed into, not pasted: a busy one takes the
    // paste whose buffer load is the moment this stage opens the menu.
    if (stage === "before paste") { f.state.busy = true; f.hooks.loaded = () => { f.state.menu = menu; }; }
    if (stage === "before Enter") f.hooks.input = (event: string) => { if (event === "paste") f.state.menu = menu; };
    await expect(f.deliver(session("preserve this"))).rejects.toThrow("human answer");
    expect(f.events).not.toContain("Enter");
    if (stage !== "before Enter") expect(f.events).not.toContain("paste");
    if (stage === "before Escape") expect(f.events).toEqual([]);
  });

  test("failed capture keeps the body retryable and a later fresh capture recovers", async () => {
    const f = fixture();
    f.state.captureFailure = true;
    await expect(f.deliver(session("yes"))).rejects.toThrow("terminal capture failed");
    expect(f.events).toEqual([]);
    f.state.captureFailure = false;
    f.state.menu = null;
    await expect(f.deliver(session("yes"))).resolves.toBe(true);
    expect(f.bodies).toEqual([session("yes")]);
  });

  test("a hold cannot fall through a paste fallback, but a new attempt captures afresh", async () => {
    const f = fixture();
    let captures = 0;
    const capture = async () => captures++ === 0 ? menu : box();
    const guard = f.inputGuard(capture);
    await expect(guard()).rejects.toThrow("human answer");
    await expect(guard()).rejects.toThrow("human answer");
    expect(captures).toBe(1);
    await expect(f.inputGuard(capture)()).resolves.toBeUndefined();
    expect(captures).toBe(2);
  });

  test("fast resume propagates a menu hold, then reuses the same pane after a human answer", async () => {
    const f = fixture();
    const content = session("Do not Deploy yet");
    await expect(f.autoResumeSessionInner("sid", content, {}, undefined, "conv", "claude")).rejects.toThrow("human answer");
    expect(f.events).toEqual([]);
    expect(f.deps.tmuxTargetLocks.size).toBe(0);
    await f.deliver(poll, "answer");
    await expect(f.autoResumeSessionInner("sid", content, {}, undefined, "conv", "claude")).resolves.toBe(true);
    expect(f.bodies).toEqual([content]);
  });

  test.each([0, 1, 2, 3])("resume propagation catch %s rethrows the exact hold and preserves ordinary fallback", async index => {
    const f = fixture();
    const error = new f.InputBlockedError("fixture menu");
    await expect(f.propagation[index](error)).rejects.toBe(error);
    await expect(f.propagation[index](new Error("ordinary failure"))).resolves.toBe(index === 3 ? false : "fallback");
    expect(f.events).toEqual([]);
  });

  test.each([
    menu,
    confirmation,
    menu.replace("Enter to select", '    Explanation: "? for shortcuts" is quoted.\nEnter to select'),
    menu.replace("Enter to select", '    Error text: command not found\nEnter to select'),
    menu.replace("Enter to select", '    Exit text: Resume this session with:\nEnter to select'),
  ])("startup capture releases a real menu hold immediately: %s", async pane => {
    const f = fixture();
    f.state.menu = pane;
    await expect(f.resumeReadiness(session("context"))).rejects.toThrow("human answer");
    expect(f.state.captures).toBe(1);
    expect(f.events).toEqual([]);
    f.state.menu = null;
    f.state.history = menu;
    await expect(f.resumeReadiness(session("context"))).resolves.toBe(true);
    await expect(f.resumeReadiness("human prose")).resolves.toBe(true);
  });

  // Claude Code's idle-resume dialog (the 2026-11-08 Head of People wake): a
  // machine wake answers Resume itself; a person's resume still gets asked.
  const idleResume = (cursorOn: "Resume" | "Start a new conversation") => [
    "Resume this conversation?",
    "This conversation has been inactive for 33d 16h 10m and is 354.6k tokens long. Resuming it will use about 6% of your 5-hour usage limit.",
    `${cursorOn === "Resume" ? "❯" : " "} 1. Resume`,
    `${cursorOn === "Resume" ? " " : "❯"} 2. Start a new conversation   Claude can look this one up if you refer to it later`,
    "Enter to select · Esc to cancel",
  ].join("\n");

  test("a machine wake answers Claude's idle-resume dialog with Resume, then comes up ready", async () => {
    const f = fixture();
    f.state.menu = idleResume("Resume");
    // The fixture's 100ms poll budget ends inside the answer's settle wait, so
    // the answer is checked first, then a fresh poll finds the agent ready.
    await f.resumeReadiness(session("wake: weekly review"));
    expect(f.events).toEqual(["Enter"]);
    expect(f.state.menu).toBeNull();
    await expect(f.resumeReadiness(session("wake: weekly review"))).resolves.toBe(true);
  });

  test("a machine wake walks the highlight onto Resume before confirming", async () => {
    const f = fixture();
    f.state.menu = idleResume("Start a new conversation");
    f.hooks.input = (event: string) => { if (event === "Up" && f.state.menu) f.state.menu = idleResume("Resume"); };
    await f.resumeReadiness(session("wake: weekly review"));
    expect(f.events).toEqual(["Up", "Enter"]);
    expect(f.state.menu).toBeNull();
  });

  test("a machine wake presses nothing when the highlight cannot be placed, and the dialog is held", async () => {
    const f = fixture();
    f.state.menu = idleResume("Start a new conversation");
    await expect(f.resumeReadiness(session("wake: weekly review"))).rejects.toThrow("human answer");
    expect(f.events).not.toContain("Enter");
  });

  test("a person's resume still holds Claude's idle-resume dialog for them", async () => {
    const f = fixture();
    f.state.menu = idleResume("Resume");
    await expect(f.resumeReadiness("human prose")).rejects.toThrow("human answer");
    expect(f.events).toEqual([]);
  });

  test("startup warning Escape checks fresh menu evidence and propagates a hold", async () => {
    const f = fixture();
    f.state.menu = `Update available\n${box()}`;
    f.hooks.capture = () => { if (f.state.captures === 1) f.state.menu = confirmation; };
    await expect(f.resumeWarnings(session("context"))).rejects.toThrow("human answer");
    expect(f.state.captures).toBe(2);
    expect(f.events).toEqual([]);
  });

  test("ordinary startup warnings retain their existing Escape behavior", async () => {
    const f = fixture();
    f.state.menu = `Update available\n${box()}`;
    f.hooks.input = (event: string) => { if (event === "Escape") f.state.menu = null; };
    await f.resumeWarnings("human prose");
    expect(f.events).toEqual(["Escape"]);
  });

  test("a card answer's resume does not Escape the dialog it is about to answer", async () => {
    const f = fixture();
    f.state.menu = `⚠ weekly limit\n${confirmation}`;
    await f.resumeWarnings(poll);
    expect(f.events).toEqual([]);
  });

  test("started-pane machine callback precedes the trust path without altering default probes", async () => {
    const f = fixture("tmux", false);
    // A held prompt, not a folder-trust dialog: assertPromptAbsent returns
    // early for trust (the launch path answers it with acceptTrustPrompt), so
    // trust is the one dialog that never parks a delivery.
    f.state.menu = menu;
    await expect(f.deliver(session("context"))).rejects.toThrow("human answer");
    expect(f.events).toEqual([]);
    expect(f.statuses).toEqual([]);
    const entry = f.deps.startedSessionTmux.get("conv");
    f.state.menu = menu;
    await expect(f.probeStartedPane(entry)).resolves.toMatchObject({ state: "ready" });
    await expect(f.probeStartedPane(entry, f.assertPromptAbsent)).rejects.toThrow("human answer");
  });

  for (const transport of ["kitty", "WezTerm", "ghostty", "Orca", "iTerm.app", "Apple_Terminal"]) {
    for (const format of [session]) test.each([menu, confirmation])(`${transport}: ${format.name} literal dialog stays composer text: %s`, async literal => {
      const f = fixture(transport);
      f.state.menu = null;
      const content = format(`Captured output:\n${literal}\nEnd of quoted evidence.`);
      await expect(f.deliver(content)).resolves.toBe(true);
      expect(f.bodies).toEqual([content]);
      expect(f.events).toEqual(["paste", "Enter"]);
      expect(f.pendingInteractivePrompts.get("sid")).toBe(f.prompt);
    });

    test(`${transport}: live menu holds without input or resume; ready composer recovers`, async () => {
      const f = fixture(transport);
      const content = session("Do not Deploy yet");
      await expect(f.deliver(content)).rejects.toThrow("human answer");
      expect(f.events).toEqual([]);
      expect(f.pendingInteractivePrompts.get("sid")).toBe(f.prompt);
      expect(f.closed).toEqual([]);
      f.state.menu = null;
      f.state.history = menu;
      await expect(f.deliver(content)).resolves.toBe(true);
      expect(f.bodies).toEqual([content]);
      expect(f.events).toEqual(["paste", "Enter"]);
    });

    test(`${transport}: explicit human poll keeps its existing input path without capture`, async () => {
      const f = fixture(transport);
      f.state.captureFailure = true;
      await expect(f.deliver(poll, "answer")).resolves.toBe(true);
      expect(f.state.captures).toBe(0);
      expect(f.closed).toHaveLength(1);
      expect(f.events).toEqual(transport === "iTerm.app" || transport === "Apple_Terminal" ? ["poll-script"] : ["Enter"]);
    });

    test(`${transport}: a capture failure preserves pending input`, async () => {
      const f = fixture(transport);
      f.state.captureFailure = true;
      await expect(f.deliver(session("yes"))).rejects.toThrow("terminal capture failed");
      expect(f.events).toEqual([]);
    });
  }

  test.each(["kitty", "WezTerm", "ghostty", "Orca", "iTerm.app"])("%s rechecks after paste before submitting", async transport => {
    const f = fixture(transport);
    f.state.menu = null;
    f.hooks.input = (event: string) => { if (event === "paste") f.state.menu = menu; };
    await expect(f.deliver(session("preserve"))).rejects.toThrow("human answer");
    expect(f.events).toEqual(["paste"]);
  });

  // Issue 57: a session resumed by hand in a herdr pane got a second copy in
  // tmux on the next send whenever the pane could not be reached, forking the
  // transcript. A live agent's failures now hold the message; only a streak
  // that lasts stops the agent, and the resume then replaces it.
  test("an unreachable live agent is held, then replaced, never resumed beside", async () => {
    const f = fixture("herdr");
    const resumes: unknown[][] = [];
    f.hooks.resume = (...args: unknown[]) => {
      expect(f.reaped).toEqual([4242]);
      resumes.push(args);
      return true;
    };
    for (let attempt = 1; attempt <= 4; attempt++) {
      await expect(f.deliver(session("keep one copy"), `m${attempt}`)).resolves.toBe(false);
      f.clock.now += 20_000;
    }
    expect(f.reaped).toEqual([]);
    expect(resumes).toEqual([]);
    await expect(f.deliver(session("keep one copy"), "m5")).resolves.toBe(true);
    expect(f.reaped).toEqual([4242]);
    expect(resumes).toHaveLength(1);
  });

  // jx72xn9 (2026-11-04): a session resumed by hand in a plain Ghostty window
  // took nothing for nine hours while every send retried as a failure, and the
  // sender saw only "Connecting...". It is held now, naming the terminal, at a
  // slow recheck that spends no retries, and the person's process is left alone.
  // Ghostty is typed into through AppleScript, so it holds only when that is out of reach.
  // A terminal with no injector at all (VS Code's) once went down the iTerm2
  // AppleScript path and failed every attempt, as Orca did before it had one.
  test.each([["Alacritty", "Alacritty"], ["ghostty", "Ghostty"], ["vscode", "vscode"]])("a live agent in %s is held with the terminal named, never retried or replaced", async (transport, label) => {
    const f = fixture(transport);
    f.state.ghosttyScriptable = false;
    f.hooks.resume = () => { throw new Error("resumed beside the person's own process"); };
    for (let attempt = 0; attempt < 6; attempt++) {
      await f.scan([{ _id: "update", content: session("are you there?"), retry_count: 0 } as any]);
      f.clock.now += 60_000;
    }
    // The attempt's own delivery timeout aside, one recheck is armed, at the hold's pace.
    const rechecks = f.timers.filter((t: { ms: number }) => t.ms < 180_000);
    expect(rechecks.map((t: { ms: number }) => t.ms)).toEqual([60_000]);
    await rechecks[0].fn();
    expect(f.events).toEqual(["hold:update"]);
    expect(unreachableTerminalOf(f.holds[0]?.holdReason)).toBe(label);
    expect(f.reaped).toEqual([]);
    expect(f.bodies).toEqual([]);
  });

  // pl-1134: a subagent a person took over runs as its own process only once
  // the copy inside its parent's process has stopped. Until then the message
  // is held with that reason, at the hold's pace, before any process lookup
  // or resume could start a second copy.
  test("a subagent whose in-process copy still runs is held, never looked up or resumed", async () => {
    const f = fixture();
    f.hooks.promote = async () => { throw new PromotionHoldError("waiting for its parent to stop it"); };
    f.hooks.resume = () => { throw new Error("resumed beside the in-process copy"); };
    await f.scan([{ _id: "update", content: "take it from here", retry_count: 0 } as any]);
    const rechecks = f.timers.filter((t: { ms: number }) => t.ms < 180_000);
    expect(rechecks.map((t: { ms: number }) => t.ms)).toEqual([10_000]);
    await rechecks[0].fn();
    expect(f.holds).toEqual([{ id: "update", holdReason: "waiting for its parent to stop it" }]);
    expect(f.bodies).toEqual([]);
    expect(f.reaped).toEqual([]);
  });

  test("AppleScript defaults preserve human submit and explicit poll scripts", () => {
    const f = fixture();
    const human = f.buildAppleScript("iTerm2", "/dev/ttys-test", "hello", null);
    expect(human.script).toContain('tell s to write text ""');
    const answer = f.buildAppleScript("iTerm2", "/dev/ttys-test", poll, f.parsePollMessage(poll));
    expect(answer.script).toContain('tell s to write text "Enter" without newline');
    const machinePaste = f.buildAppleScript("iTerm2", "/dev/ttys-test", session("hello"), null, false, true, false);
    expect(machinePaste.script).not.toContain('tell s to write text ""');
  });

  // A session launched with its first message as the prompt argument: delivery
  // confirms that message from the transcript and never puts it in the composer.
  describe("a message the launch command carried", () => {
    const userRow = JSON.stringify({ type: "user", message: { role: "user", content: "the brief" } });
    const carry = (f: ReturnType<typeof fixture>, opts: { taken?: boolean; age?: number } = {}) => {
      const transcript = path.join(f.directory, "sid.jsonl");
      if (opts.taken) fs.writeFileSync(transcript, `${JSON.stringify({ type: "mode", mode: "normal" })}\n${userRow}\n`);
      f.launchPromptCarries.set("update", { conversationId: "conv", tmuxSession: "target", projectPath: f.directory, sessionId: "sid", transcript, startedAt: f.clock.now - (opts.age ?? 0) });
    };

    test.each([true, false])("is delivered by its transcript row, not a paste (session linked: %s)", async cached => {
      const f = fixture("tmux", cached);
      f.state.menu = null;
      carry(f, { taken: true });
      await expect(f.deliver("the brief")).resolves.toBe(true);
      expect(f.events).toEqual([]);
      expect(f.launchPromptCarries.size).toBe(0);
      // Terminal, from the local echo: an "injected" row waits on ingest, and the
      // healer re-pends it for a second paste when ingest stalls (jx74wc8).
      expect(f.statuses).toContainEqual(expect.objectContaining({ messageId: "update", status: "delivered" }));
    });

    // A spawn's delivery is already running when the start carries its brief,
    // and tries the cloud rail on every tick of its wait. That rail failing for
    // a local conversation must not erase the carry's echo record, or the
    // brief's transcript turn never carries its row id and the server cannot
    // name its sender.
    test.each([true, false])("leaves the launch's echo record for the transcript turn to pair (session linked: %s)", async cached => {
      const f = fixture("tmux", cached);
      f.state.menu = null;
      const ledger = f.deps.deliveryEchoLedger();
      f.deps.cloudAgents.deliver = async () => {
        if (!f.launchPromptCarries.size) {
          carry(f, { taken: true });
          ledger.expect({ messageId: "update", conversationId: "conv", payload: "the brief" });
        }
        return null;
      };
      await expect(f.deliver("the brief")).resolves.toBe(true);
      expect(f.bodies).toEqual([]);
      // The ledger keeps the real clock, not the fixture's.
      const stamped = ledger.stamp("conv", [{ messageUuid: "u1", role: "human", content: "the brief", timestamp: Date.now() + 1000 }]);
      expect(stamped[0].deliveryIds).toEqual(["update"]);
    });

    test("keeps the carry when the delivered mark fails, so the retry settles it instead of pasting", async () => {
      const f = fixture("tmux", true);
      f.state.menu = null;
      carry(f, { taken: true });
      f.deps.syncService.updateMessageStatus = async () => { throw new Error("backend down"); };
      await expect(f.deliver("the brief")).rejects.toThrow("backend down");
      expect(f.launchPromptCarries.size).toBe(1);
      expect(f.bodies).toEqual([]);
    });

    test("is not pasted by a delivery that was already waiting for the session to start", async () => {
      const f = fixture("tmux", false);
      f.state.menu = null;
      // The start registers the carry after delivery's first admission, while
      // delivery is still reading the pane for readiness.
      f.hooks.capture = () => { if (!f.launchPromptCarries.size) carry(f, { taken: true }); };
      await expect(f.deliver("the brief")).resolves.toBe(true);
      expect(f.events).toEqual([]);
      expect(f.bodies).toEqual([]);
    });

    test("is held while the agent is still booting, and pasted by nobody", async () => {
      const f = fixture();
      f.state.menu = null;
      carry(f);
      await expect(f.deliver("the brief")).rejects.toThrow("AGENT_STDIN_NOT_READY");
      expect(f.events).toEqual([]);
      expect(f.launchPromptCarries.size).toBe(1);
    }, 60_000);

    test("goes back to the composer when the launch died", async () => {
      const f = fixture();
      f.state.menu = "zsh: command not found: claude";
      carry(f);
      await expect(f.deliver("the brief")).resolves.toBe(false);
      expect(f.events).toEqual([]);
      f.state.menu = null;
      await expect(f.deliver("the brief")).resolves.toBe(true);
      expect(f.bodies).toEqual(["the brief"]);
    });

    test("goes back to the composer once the carry has lapsed", async () => {
      const f = fixture();
      f.state.menu = null;
      carry(f, { age: 11 * 60_000 });
      await expect(f.deliver("the brief")).resolves.toBe(true);
      expect(f.bodies).toEqual(["the brief"]);
    });
  });

  describe("delivery budget and write cap", () => {
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));

    test("a timed-out attempt keeps its slot until it settles, so a retry never writes over it", async () => {
      // A 157 KB prompt typed for 7 minutes was timed out at 3 and retried
      // over itself; the pane got a second copy (jx7b88a, 2026-10-05).
      const f = fixture();
      f.state.menu = null;
      let releaseHang: () => void = () => {};
      const hang = new Promise<void>(resolve => { releaseHang = resolve; });
      let writes = 0;
      f.hooks.exec = async (args: string[]) => {
        if (args[0] === "send-keys" && args.includes("-l")) { writes++; await hang; }
      };
      const first = f.scan([{ _id: "update", content: "continue" }]);
      for (let i = 0; i < 20 && writes === 0; i++) await tick();
      expect(writes).toBe(1);
      const budget = f.timers.find((t: any) => t.ms === deliveryTimeoutMsFor("continue", undefined, 180_000));
      expect(budget).toBeDefined();
      await budget!.fn();
      await first;
      // The retry is scheduled, not yet fired: the slot is still held.
      const retry = f.timers.find((t: any) => t.ms === 1000 && !t.cancelled);
      expect(retry).toBeDefined();
      expect(f.deps.messagesInFlight.has("update")).toBe(true);
      await retry!.fn();
      expect(f.events).toEqual(["retry:update"]);
      expect(f.bodies).toEqual([]);
      // The retry re-pends the row; the scan finds the attempt still in flight.
      await f.scan([{ _id: "update", content: "continue", retry_count: 1 }]);
      expect(writes).toBe(1);
      expect(f.deps.messagesInFlight.has("update")).toBe(true);
      releaseHang();
      for (let i = 0; i < 50 && f.deps.messagesInFlight.has("update"); i++) await tick();
      expect(f.bodies).toEqual(["continue"]);
      expect(f.deps.messagesInFlight.has("update")).toBe(false);
      expect(f.deps.conversationDeliveryActive.has("conv")).toBe(false);
    });

    test("an attempt that never settles is reclaimed past its ttl, and never pastes once it wakes", async () => {
      // Under load 500 an attempt hung before its paste and never returned. It
      // kept the conversation's slot, and every later message to the session
      // was skipped as "delivery already active" for hours (jx77xjt, 2026-10-16).
      const f = fixture();
      f.state.menu = null;
      let releaseHang: () => void = () => {};
      const hang = new Promise<void>(resolve => { releaseHang = resolve; });
      const claim = f.deps.syncService.claimPendingMessageForDelivery;
      let claims = 0;
      f.deps.syncService.claimPendingMessageForDelivery = async (...args: [string]) => {
        // The scanner claims first; the second claim is the attempt's own admission.
        if (++claims === 2) await hang;
        return claim(...args);
      };
      const first = f.scan([{ _id: "update", content: "continue" }]);
      for (let i = 0; i < 20 && claims < 2; i++) await tick();
      const budget = f.timers.find((t: any) => t.ms === deliveryTimeoutMsFor("continue", undefined, 180_000));
      await budget!.fn();
      await first;
      expect(f.deps.conversationDeliveryActive.has("conv")).toBe(true);
      await f.timers.find((t: any) => t.ms === 1000 && !t.cancelled)!.fn();
      const entry = f.deps.messagesInFlight.get("update");
      entry.ts -= entry.ttlMs + 1;
      await f.scan([{ _id: "update", content: "continue", retry_count: 1 }]);
      expect(f.bodies).toEqual(["continue"]);
      expect(f.deps.conversationDeliveryActive.has("conv")).toBe(false);
      // The abandoned attempt wakes: its admission is refused before any paste,
      // and it releases nothing the next delivery holds.
      f.deps.conversationDeliveryActive.add("conv");
      releaseHang();
      for (let i = 0; i < 50; i++) await tick();
      expect(f.bodies).toEqual(["continue"]);
      expect(f.deps.conversationDeliveryActive.has("conv")).toBe(true);
    });

    const exhausted = async (submitted: boolean, recovered = false) => {
      const f = fixture();
      f.state.menu = null;
      f.hooks.prepare = async () => { throw new TmuxDeliveryExhaustedError("update", 3, submitted); };
      const cancelled: string[] = [];
      const refused: string[] = [];
      const rows: any[] = [];
      f.deps.syncService.cancelPendingMessage = async (id: string) => { cancelled.push(id); };
      f.deps.syncService.reportPaneRefused = async (id: string) => { refused.push(id); return { recovered }; };
      f.deps.syncService.addMessage = async (row: any) => { rows.push(row); return "row-1"; };
      await f.scan([{ _id: "update", content: "continue" }]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.bodies).toEqual([]);
      expect(f.events.filter((e: string) => /^(retry|hold):/.test(e))).toEqual([]);
      expect(f.deps.messagesInFlight.size).toBe(0);
      return { cancelled, refused, rows };
    };

    test("a submitted message the pane took the capped number of times is cancelled and said in the session", async () => {
      const { cancelled, refused, rows } = await exhausted(true);
      expect(cancelled).toEqual(["update"]);
      expect(refused).toEqual([]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ conversationId: "conv", role: "system", subtype: "delivery_failed" });
      expect(parseDeliveryFailedNotice(rows[0].content)).toEqual({ writes: 3, submitted: true, message: "continue", complete: true });
    });

    test("a message the pane never showed is reported as refused, and said in the session when nothing recovers it", async () => {
      const { cancelled, refused, rows } = await exhausted(false);
      expect(cancelled).toEqual([]);
      expect(refused).toEqual(["update"]);
      expect(rows).toHaveLength(1);
      expect(parseDeliveryFailedNotice(rows[0].content)).toEqual({ writes: 3, submitted: false, message: "continue", complete: true });
      expect(rows[0].content).toStartWith("This message never reached the agent");
    });

    test("a refused message the server recovers (restart and resend) posts no failure", async () => {
      const { cancelled, refused, rows } = await exhausted(false, true);
      expect(cancelled).toEqual([]);
      expect(refused).toEqual(["update"]);
      expect(rows).toEqual([]);
    });
  });
});
