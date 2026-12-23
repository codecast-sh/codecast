import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keepSyntheticPrompts, LedgerMap } from "./syntheticPromptLedger.js";
import {
  closeSyntheticPrompt,
  nextSyntheticPromptUuid,
  retireGonePrompt,
  syntheticPromptTestSeam,
} from "./daemon.js";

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
  syntheticPromptTestSeam.lastEmittedSyntheticPrompt.clear();
  syntheticPromptTestSeam.closedSyntheticPrompts.clear();
});

describe("closeSyntheticPrompt", () => {
  test("syncs a tool_result for the emitted card and clears the re-emit record", async () => {
    syntheticPromptTestSeam.lastEmittedSyntheticPrompt.set(SID, UUID);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "Closed in the terminal");

    expect(calls.length).toBe(1);
    const msg = calls[0].messages[0];
    expect(calls[0].conversationId).toBe(CONV);
    expect(msg.messageUuid).toBe(`${UUID}-closed`);
    expect(msg.toolResults).toEqual([{ toolUseId: UUID, content: "Closed in the terminal" }]);
    expect(syntheticPromptTestSeam.lastEmittedSyntheticPrompt.has(SID)).toBe(false);
    expect(syntheticPromptTestSeam.closedSyntheticPrompts.get(UUID)).toBe(1);
  });

  test("is a no-op with nothing synthetic on record", async () => {
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "whatever");
    expect(calls.length).toBe(0);
  });

  test("never closes a limit banner (no tool_use to resolve)", async () => {
    syntheticPromptTestSeam.lastEmittedSyntheticPrompt.set(SID, `limit-dialog-${SID}-abc-123`);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "whatever");
    expect(calls.length).toBe(0);
    // The record survives so the limit banner's own re-emit suppression keeps working.
    expect(syntheticPromptTestSeam.lastEmittedSyntheticPrompt.has(SID)).toBe(true);
  });

  test("closing a suffixed re-emit counts against the base uuid", async () => {
    syntheticPromptTestSeam.closedSyntheticPrompts.set(UUID, 1);
    syntheticPromptTestSeam.lastEmittedSyntheticPrompt.set(SID, `${UUID}-r1`);
    const calls: Added[] = [];
    await closeSyntheticPrompt(SID, CONV, stubSync(calls), "Answered from the app: Yes");
    expect(calls[0].messages[0].toolResults[0].toolUseId).toBe(`${UUID}-r1`);
    expect(syntheticPromptTestSeam.closedSyntheticPrompts.get(UUID)).toBe(2);
  });

  test("a failed sync does not throw out of the caller", async () => {
    syntheticPromptTestSeam.lastEmittedSyntheticPrompt.set(SID, UUID);
    const failing = { addMessages: async () => { throw new Error("offline"); } } as any;
    await closeSyntheticPrompt(SID, CONV, failing, "Closed in the terminal");
  });
});

describe("nextSyntheticPromptUuid", () => {
  test("first emit uses the content-deterministic id unchanged", () => {
    expect(nextSyntheticPromptUuid(UUID)).toBe(UUID);
  });

  test("re-detecting a menu closed before mints a fresh id, so the new card is not born answered", () => {
    syntheticPromptTestSeam.closedSyntheticPrompts.set(UUID, 1);
    expect(nextSyntheticPromptUuid(UUID)).toBe(`${UUID}-r1`);
    syntheticPromptTestSeam.closedSyntheticPrompts.set(UUID, 2);
    expect(nextSyntheticPromptUuid(UUID)).toBe(`${UUID}-r2`);
  });
});

describe("a card its daemon did not live to close", () => {
  const { lastEmittedSyntheticPrompt, closedSyntheticPrompts } = syntheticPromptTestSeam;

  test("is closed once its menu has been off the screen for 90 s, and only once", async () => {
    lastEmittedSyntheticPrompt.set(SID, UUID);
    const calls: Added[] = [];
    await retireGonePrompt(SID, CONV, stubSync(calls), 1_000);
    await retireGonePrompt(SID, CONV, stubSync(calls), 60_000);
    expect(calls).toEqual([]);
    await retireGonePrompt(SID, CONV, stubSync(calls), 92_000);
    await retireGonePrompt(SID, CONV, stubSync(calls), 300_000);
    expect(calls.map((c) => c.messages[0].messageUuid)).toEqual([`${UUID}-closed`]);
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
