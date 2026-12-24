import { afterEach, describe, expect, test } from "bun:test";
import { releasePromptHold, setPendingRedrive } from "./pendingPromptHold";
import { TmuxPaneHeldError } from "./tmuxDeliveryJournal";
import { cleanupFixtures, fixture, session } from "./test-helpers/machinePromptFixture";

afterEach(cleanupFixtures);

describe("pending_messages writes from a delivery that cannot go in yet", () => {
  // ct-101300: one busy pane in jx70102 held 30 messages for up to 75 hours,
  // each retried alone on a 5 s timer: a pre-paste "injected" mark and a
  // re-pend, two full pending_messages writes per message every ~6.5 s
  // (288k cycles in 3.5 days on one daemon, ~14 writes/s across prod). The
  // pane's owner blocks every message alike, so the conversation is held
  // and re-driven when the turn settles.
  test("messages behind a pane another write owns hold the conversation, not a 5 s loop each", async () => {
    const f = fixture();
    f.state.menu = null;
    f.hooks.prepare = async () => { throw new TmuxPaneHeldError("an earlier message still owns the terminal input"); };
    const rows = ["a", "b", "c"].map((_id) => ({ _id, content: "continue" }));
    const writes = () => f.statuses.length + f.events.filter((e: string) => /^(retry|hold):/.test(e)).length;
    // Nine 5 s ticks, one hold window: scan, then fire the retry timers that came due.
    for (let tick = 0; tick < 9; tick++) {
      await f.scan(rows);
      await new Promise((resolve) => setImmediate(resolve));
      for (const timer of f.timers.filter((t: { ms: number; cancelled: boolean }) => t.ms === 5000 && !t.cancelled)) {
        timer.cancelled = true;
        await timer.fn();
      }
    }
    console.log(`[ct-101300] 3 messages behind a held pane, 45 s: ${writes()} pending_messages writes`);
    expect(f.bodies).toEqual([]);
    expect(writes()).toBe(2);
    expect(f.events).toEqual(["hold:a"]);
    expect(f.holds[0]?.holdReason).toBe("waiting for terminal input confirmation");
    expect(f.deps.messagesInFlight.size).toBe(0);
    // The turn settles (sendAgentStatus releases the hold) and the pane is free.
    let redriven = 0;
    setPendingRedrive(() => { redriven++; });
    f.hooks.prepare = async () => null;
    expect(releasePromptHold("conv")).toBe(true);
    expect(redriven).toBe(1);
    await f.scan(rows);
    expect(f.bodies).toEqual(["continue", "continue", "continue"]);
  }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine

  // ct-101300: a message to a killed session whose pane is gone. The resume
  // gate refused it only after the row was marked "injected", and the
  // failure retry re-pended it: two row writes per attempt, forever. The
  // gate is asked first now, and the row waits as pending, unwritten.
  test("a message to a killed session with no pane settles as pending instead of cycling", async () => {
    const f = fixture("tmux", true);
    f.hooks.live = () => ({ tmuxTarget: null, proc: null });
    f.hooks.resume = () => false;
    f.hooks.repair = () => false;
    f.hooks.retired = true;
    const writes = () => f.statuses.length + f.events.filter((e: string) => /^(retry|hold):/.test(e)).length;
    for (let attempt = 0; attempt < 10; attempt++) {
      await f.scan([{ _id: "late", content: session("are you there?"), retry_count: 0 } as any]);
      for (const timer of f.timers.filter((t: { ms: number; cancelled: boolean }) => !t.cancelled && t.ms < 180_000)) {
        timer.cancelled = true;
        await timer.fn();
      }
    }
    console.log(`[ct-101300] 10 scans of a message to a killed, pane-less session: ${writes()} pending_messages writes`);
    expect(writes()).toBe(0);
    expect(f.bodies).toEqual([]);
    expect(f.deps.messagesInFlight.size).toBe(0);
    // A person revives the session: the same row goes out on the next scan.
    f.hooks.retired = false;
    let resumed = 0;
    f.hooks.resume = () => { resumed++; return true; };
    await f.scan([{ _id: "late", content: session("are you there?"), retry_count: 0 } as any]);
    expect(resumed).toBe(1);
    expect(f.statuses.length).toBeGreaterThan(0);
    expect(f.events.filter((e: string) => /^(retry|hold):/.test(e))).toEqual([]);
  });
});
