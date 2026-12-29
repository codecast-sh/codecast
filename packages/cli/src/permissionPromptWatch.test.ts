import { describe, expect, test } from "bun:test";
import { hookPromptStillOpen, watchPromptSettled, type PendingTool } from "./permissionPromptWatch";

const RM: PendingTool = { tool_name: "Bash", arguments_preview: "cd /tmp/x && rm -f page/*" };
const NEXT: PendingTool = { tool_name: "Bash", arguments_preview: "ls page" };

// Drives the watch through a scripted sequence of transcript reads, one per tick.
async function run(reads: (PendingTool | null)[], toolName = "Bash") {
  let i = 0;
  let settled = 0;
  const stop = watchPromptSettled({
    readPending: async () => reads[Math.min(i++, reads.length - 1)],
    toolName,
    onSettled: () => { settled++; },
    intervalMs: 1,
  });
  await new Promise((r) => setTimeout(r, 40));
  stop();
  return { settled, reads: i };
}

describe("watchPromptSettled", () => {
  test("settles when the held call gets its result (Claude's own timeout denial)", async () => {
    expect((await run([RM, RM, null])).settled).toBe(1);
  });

  test("settles when a later call replaces the held one", async () => {
    expect((await run([RM, NEXT])).settled).toBe(1);
  });

  test("never settles while the call stays pending", async () => {
    expect((await run([RM])).settled).toBe(0);
  });

  test("does not settle before the call has been seen (transcript not flushed yet)", async () => {
    expect((await run([null, null, NEXT])).settled).toBe(0);
    expect((await run([null, RM, RM])).settled).toBe(0);
  });

  test("stops reading once settled", async () => {
    const r = await run([RM, null]);
    expect(r.settled).toBe(1);
    expect(r.reads).toBe(2);
  });
});

test("a card that waited is still wanted while its hook waits, or while the terminal shows the call it gave up on", async () => {
  const open = (over: Partial<Parameters<typeof hookPromptStillOpen>[0]>) => hookPromptStillOpen({ hookWaits: false, ended: false, current: true, toolName: "Bash", readPending: async () => RM, ...over });
  expect(await open({ hookWaits: true, current: false, readPending: undefined })).toBe(true);
  expect(await open({ hookWaits: true, ended: true })).toBe(false);
  expect(await open({ ended: true })).toBe(false);
  expect(await open({})).toBe(true); // the hook ran out of time, the terminal still asks
  expect(await open({ current: false })).toBe(false); // the session moved on
  expect(await open({ readPending: async () => null })).toBe(false); // answered in the terminal
  expect(await open({ readPending: async () => { throw new Error("unreadable"); } })).toBe(true);
});
