// Who hears that a program of a session was ended for memory: the agent, the people reading, or both.
import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isMachineDeliveredMessage, isMemoryNoticeClientId } from "@codecast/shared/contracts";
import { reportMemoryKill } from "./memoryScope.js";

test("a kill inside a working agent is a line in its conversation, not a failed session", async () => {
  const calls: unknown[][] = [];
  const sync = {
    addMessage: async (message: { role: string; content: string }) => { calls.push(["line", message.role, message.content]); return ""; },
    setSessionError: async (...args: unknown[]) => { calls.push(["error", ...args]); },
    enqueueUserMessage: async () => { throw new Error("nothing here is for the agent"); },
  };
  await reportMemoryKill(sync, "c1", "Linux killed python3.", true);
  await reportMemoryKill(sync, "c1", "Linux killed claude.", false);
  await reportMemoryKill(sync, "c1", "Codecast ends nothing.", undefined);
  expect(calls).toEqual([
    ["line", "system", "Linux killed python3. The agent is still running."],
    ["error", "c1", "Linux killed claude.", { force: true }],
    ["line", "system", "Codecast ends nothing."],
  ]);
});

test("an agent that works on is told what was ended, as codecast, and people read it once", async () => {
  const sent: string[][] = [], lines: string[] = [];
  let answer: () => Promise<string | null> = async () => "m1";
  const sync = {
    addMessage: async (message: { content: string }) => { lines.push(message.content); },
    setSessionError: async (_: string, message?: string) => { lines.push("error: " + message); },
    enqueueUserMessage: async (...args: unknown[]) => { sent.push(args as string[]); return answer(); },
  };
  const ended = ["Codecast ended bun.", true, "It will meet the same limit."] as const;
  await reportMemoryKill(sync, "c1", ...ended);
  expect(sent[0]!.slice(0, 2)).toEqual(["c1", '<session-message from="unknown" name="codecast" intent="inform">\nCodecast ended bun. It will meet the same limit.\n</session-message>']);
  expect(sent[0]!.length).toBe(3); // never marked as a person's
  expect(isMachineDeliveredMessage(sent[0]![1])).toBe(true);
  expect(isMemoryNoticeClientId(sent[0]![2])).toBe(true);
  expect(lines).toEqual([]);
  // The next ended branch is news of its own.
  await reportMemoryKill(sync, "c1", ...ended);
  expect(sent[1]![2]).not.toBe(sent[0]![2]!);

  // What the agent cannot be told, people still read.
  const warned = spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (answer of [async () => null, async () => { throw new Error("offline"); }]) await reportMemoryKill(sync, "c1", ...ended);
  } finally { warned.mockRestore(); }
  expect(lines.splice(0)).toEqual(Array(2).fill("Codecast ended bun. The agent is still running."));
  sent.length = 0;
  await reportMemoryKill(sync, "c1", ended[0], false, ended[2]); // a message would start the agent again
  await reportMemoryKill(sync, "c1", ended[0], undefined, ended[2]);
  expect([sent, lines]).toEqual([[], ["error: Codecast ended bun.", "Codecast ended bun."]]);
});

test("every place that reports a memory kill hands the agent's part on", () => {
  const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
  const calls = ["daemon.ts", "taskScheduler.ts"].flatMap((file) => read(file).match(/reportMemoryKill\(ownLines.*/g) ?? []);
  expect(calls.length).toBe(4);
  for (const call of calls) expect(call).toContain(", ...news)");
  expect(read("claudeSdk/backend.ts")).toContain("memoryError: (...news) => this.deps.memoryError?.(conversationId, ...news)");
});
