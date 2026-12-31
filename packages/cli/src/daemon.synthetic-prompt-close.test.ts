import { beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as interactivePrompt from "./interactivePrompt.js";
import { functionBlock } from "./test-helpers/sourceRegion.js";
import { closedSyntheticPrompts, keepSyntheticPrompts, lastEmittedSyntheticPrompt, LedgerMap, nextSyntheticPromptUuid, retireGonePrompt } from "./syntheticPromptLedger.js";
import { closeSyntheticPrompt, jsonlTailEndsWithLimitBanner, tailTurnFinished } from "./daemon.js";

// Regression coverage for the eternal open question (2026-08-21, "Product
// aggregation super page"): a scraped TUI menu (a /model confirmation) has no
// JSONL counterpart, so nothing ever wrote a tool_result for its synthetic
// AskUserQuestion card. The card stayed an open, answerable question in the
// conversation forever, and clicking it fired keys into whatever the pane
// showed by then. The daemon now retires its own card: a tool_result message
// is synced when the answer flows through delivery or when the heartbeat sees
// the menu gone.

const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeffff0000";
const CONV = "jx7test0000000000000000000000000";
const UUID = `interactive-prompt-${SID}-abcdef0123456789`;

type Added = { conversationId: string; messages: any[] };

function stubSync(calls: Added[]) {
  return { addMessages: async (params: Added) => { calls.push(params); } } as any;
}

beforeEach(() => {
  lastEmittedSyntheticPrompt.clear();
  closedSyntheticPrompts.clear();
});

describe("closeSyntheticPrompt", () => {
  test("syncs a tool_result for the emitted card and clears the re-emit record", async () => {
    lastEmittedSyntheticPrompt.set(SID, UUID);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "Closed in the terminal");

    expect(calls.length).toBe(1);
    const msg = calls[0].messages[0];
    expect(calls[0].conversationId).toBe(CONV);
    expect(msg.messageUuid).toBe(`${UUID}-closed`);
    expect(msg.toolResults).toEqual([{ toolUseId: UUID, content: "Closed in the terminal" }]);
    expect(lastEmittedSyntheticPrompt.has(SID)).toBe(false);
    expect(closedSyntheticPrompts.get(UUID)).toBe(1);
  });

  test("is a no-op with nothing synthetic on record", async () => {
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "whatever");
    expect(calls.length).toBe(0);
  });

  test("never closes a limit banner (no tool_use to resolve)", async () => {
    lastEmittedSyntheticPrompt.set(SID, `limit-dialog-${SID}-abc-123`);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "whatever");
    expect(calls.length).toBe(0);
    // The record survives so the limit banner's own re-emit suppression keeps working.
    expect(lastEmittedSyntheticPrompt.has(SID)).toBe(true);
  });

  test("closing a suffixed re-emit counts against the base uuid", async () => {
    closedSyntheticPrompts.set(UUID, 1);
    lastEmittedSyntheticPrompt.set(SID, `${UUID}-r1`);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "Answered from the app: Yes");
    expect(calls[0].messages[0].toolResults[0].toolUseId).toBe(`${UUID}-r1`);
    expect(closedSyntheticPrompts.get(UUID)).toBe(2);
  });

  test("a failed sync does not throw out of the caller", async () => {
    lastEmittedSyntheticPrompt.set(SID, UUID);
    const failing = { addMessages: async () => { throw new Error("offline"); } } as any;
    await closeSyntheticPrompt(SID, CONV, failing, "Closed in the terminal");
  });
});

describe("nextSyntheticPromptUuid", () => {
  test("first emit uses the content-deterministic id unchanged", () => {
    expect(nextSyntheticPromptUuid(UUID)).toBe(UUID);
  });

  test("re-detecting a menu closed before mints a fresh id, so the new card is not born answered", () => {
    closedSyntheticPrompts.set(UUID, 1);
    expect(nextSyntheticPromptUuid(UUID)).toBe(`${UUID}-r1`);
    closedSyntheticPrompts.set(UUID, 2);
    expect(nextSyntheticPromptUuid(UUID)).toBe(`${UUID}-r2`);
  });
});

describe("a card its daemon did not live to close", () => {
  // The heartbeat's own check, run whole over a scripted terminal: the daemon
  // has just started, so nothing is pending and only the kept record is left.
  const source = readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(
    ["heartbeatHealthCheck", "checkForInteractivePrompt"].map((name) => functionBlock(source, name).text.replace(/^export /, "")).join("\n"),
  );
  const TRUST = "Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit\nEnter to confirm · Esc to cancel";
  const QUESTION = "Ship the change?\n❯ 1. Deploy\n  2. Deny\nEnter to select · Esc to cancel";
  const IDLE = "All done.\n\n❯ \n";

  function restarted(asksInTranscript = false, more: Record<string, unknown> = {}) {
    lastEmittedSyntheticPrompt.set(SID, UUID);
    const calls: Added[] = [];
    const pending = new Map<string, any>();
    // The check catches its own errors, so a helper this list lacks would read as an unreadable screen.
    const missing: string[] = [];
    let now = 1_000_000, screen: string | Error = IDLE;
    const deps: Record<string, unknown> = {
      ...interactivePrompt, Date: { now: () => now }, setTimeout: (run: () => void) => run(),
      swapHeld: () => false, isSupersededInPass: () => false, resumeSessionCache: new Map([[SID, "pane"]]),
      stopWatch: () => () => false, resumeInFlight: new Set(), expectedHibernationExits: new Set(), restartingSessionIds: new Map(), RESTART_GUARD_TTL_MS: 1,
      isTmuxSessionMissingError: () => false, handleDeadSession: async () => {}, log: (line: string) => { if (/is not (defined|a function)/.test(line)) missing.push(line); },
      tmuxExec: async (args: string[]) => {
        if (args[0] === "capture-pane" && screen instanceof Error) throw screen;
        return { stdout: args[0] === "capture-pane" ? screen : "" };
      },
      syncServiceRef: stubSync(calls), readConversationCache: () => ({ [SID]: CONV }),
      pendingInteractivePrompts: pending, lastEmittedSyntheticPrompt, retireGonePrompt, closeSyntheticPrompt,
      findSessionFile: () => null, primeOpenTaskScan: async () => {}, reconcileStatusFromPane: () => {},
      isAgentLoginScreen: () => false, isClaudeOnboardingScreen: () => false, claudeOfferKeepOption: () => null, isClaudeBypassWarning: () => false, isCodexUpdateDialog: () => false, isResumeCwdPicker: () => false,
      usageLimitMenuBanner: () => null, spendLimitDialogBanner: () => null, permissionRecordPending: new Map(),
      sessionHasPendingAskUserQuestion: () => asksInTranscript, autoDenyDeadline: () => null,
      nextSyntheticPromptUuid, interactivePromptMessageUuid: () => UUID, sessionPromptAnchor: () => "",
      lastSentAgentStatus: new Map(), sendAgentStatus: () => {}, ...more,
    };
    const check = new Function(...Object.keys(deps), `${code}; return heartbeatHealthCheck;`)(...Object.values(deps)) as (id: string) => Promise<void>;
    return {
      calls, pending,
      beat: async (shown: string | Error, seconds: number) => { screen = shown; now += seconds * 1000; await check(SID); expect(missing).toEqual([]); },
      closed: () => calls.flatMap((c) => c.messages.map((m) => m.messageUuid)),
    };
  }

  test("is closed once its menu has been off the screen for 90 s, and only once", async () => {
    const d = restarted();
    await d.beat(IDLE, 0);
    await d.beat(IDLE, 60);
    expect(d.closed()).toEqual([]);
    await d.beat(IDLE, 31);
    await d.beat(IDLE, 200);
    expect(d.closed()).toEqual([`${UUID}-closed`]);
  });

  test("stays open while its menu is still on the screen", async () => {
    const d = restarted();
    for (const seconds of [0, 91, 91]) await d.beat(TRUST, seconds);
    expect(d.closed()).toEqual([]);
    expect(lastEmittedSyntheticPrompt.get(SID)).toBe(UUID);
  });

  test("behind the agent's own question it is forgotten, and nothing is written over the question", async () => {
    const d = restarted(true);
    for (const seconds of [0, 91, 91]) await d.beat(QUESTION, seconds);
    await d.beat(IDLE, 91);
    await d.beat(IDLE, 91);
    expect(d.calls).toEqual([]);
    expect(lastEmittedSyntheticPrompt.has(SID)).toBe(false);
  });

  test("a screen that could not be read neither starts nor finishes the wait", async () => {
    const d = restarted();
    const failed = new Error("tmux timed out");
    await d.beat(failed, 0);
    await d.beat(failed, 91);
    await d.beat("", 91);
    expect(d.closed()).toEqual([]);
    await d.beat(IDLE, 1);
    await d.beat(failed, 91);
    expect(d.closed()).toEqual([]);
    await d.beat(IDLE, 1);
    expect(d.closed()).toEqual([`${UUID}-closed`]);
  });

  // jx728q3w, 2026-12-31: a session finished three days earlier showed Claude Code's limit dialog over a background
  // compaction. Its hourly banner moved the whole machine to another account four times.
  test.each([["after the dialog cleared", true], ["with the dialog never seen to clear", false]])("a limit dialog is reported as a park only while the session's turn is open, %s", async (_name, clears) => {
    const LIMIT = "What do you want to do?\n❯ 1. Stop and wait for limit to reset\n  2. Wait here, then continue automatically shortly\n  3. Switch to usage credits\nenter to confirm · esc to cancel";
    const prompt = JSON.stringify({ type: "user", message: { role: "user", content: "run the paid test" } });
    const answer = JSON.stringify({ type: "assistant", message: { role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "The paid test passed." }] } });
    let transcript = `${prompt}\n${answer}\n`;
    const d = restarted(false, {
      usageLimitMenuBanner: interactivePrompt.usageLimitMenuBanner, createHash, jsonlTailEndsWithLimitBanner, tailTurnFinished,
      findSessionJsonlPath: () => "transcript", readFileTailSync: () => transcript,
      addOwnMessages: (sync: any, params: Added) => sync.addMessages(params),
    });
    for (const seconds of [0, 60, 3600]) await d.beat(LIMIT, seconds);
    expect(d.calls).toEqual([]);
    // A message clears the dialog and opens a turn, which the limit stops within the same hour, maybe between two beats.
    if (clears) await d.beat(IDLE, 91);
    transcript += `${prompt}\n`;
    for (const seconds of [60, 60]) await d.beat(LIMIT, seconds);
    expect(d.calls.flatMap((c) => c.messages.map((m) => m.content))).toEqual(["You've hit your usage limit · parked at the usage limit dialog"]);
  });

  test("a close the server never got is tried again under the same id", async () => {
    lastEmittedSyntheticPrompt.set(SID, UUID);
    await closeSyntheticPrompt(SID, CONV, { addMessages: async () => { throw new Error("offline"); } } as any, "Closed in the terminal");
    expect(lastEmittedSyntheticPrompt.get(SID)).toBe(UUID);
    expect(closedSyntheticPrompts.has(UUID)).toBe(false);
  });

  test("open cards and close counts survive a restart; a broken file starts empty", () => {
    const dir = mkdtempSync(join(tmpdir(), "prompts-"));
    try {
      const file = join(dir, "kept.json");
      const boot = () => {
        const open = new LedgerMap<string>(), closed = new LedgerMap<number>();
        keepSyntheticPrompts(file, open, closed, () => {});
        return { open, closed };
      };
      const first = boot();
      first.open.set(SID, UUID);
      first.open.set("other", "x");
      first.open.delete("other");
      first.closed.set(UUID, 2);
      const second = boot();
      expect([...second.open]).toEqual([[SID, UUID]]);
      expect([...second.closed]).toEqual([[UUID, 2]]);
      writeFileSync(file, "{");
      expect(boot().open.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
