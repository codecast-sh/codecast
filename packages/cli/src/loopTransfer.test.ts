import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LoopTransfers } from "./loopTransfer.js";

test("a live timer stays local and a native fire before exit cancels the journal", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loop-transfer-"));
  try {
    let alive = true;
    const calls: boolean[] = [];
    const journal = new LoopTransfers(dir, async (_, probe) => {
      calls.push(probe);
      return probe ? "ready" : "scheduled";
    }, async () => alive);
    const transcript = path.join(dir, "session.jsonl");
    fs.writeFileSync(transcript, "");
    const ticket = { conversation_id: "conv", device_id: "local", session_id: "session", armed_at: 100, wakeup_at: 200, prompt: "next" };
    const owner = { pid: 1, sessionId: "session" };
    const drain = () => journal.drain(error => { throw new Error(error); });
    for (const row of [
      { type: "system", subtype: "scheduled_task_fire" },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "ScheduleWakeup" }] } },
    ]) {
      alive = true;
      expect(await journal.prepare({ ticket, owner, transcript, size: fs.statSync(transcript).size })).toBe(true);
      await drain();
      expect(fs.readdirSync(dir)).toHaveLength(2);
      fs.appendFileSync(transcript, JSON.stringify(row) + "\n");
      alive = false;
      await drain();
      expect(fs.readdirSync(dir)).toEqual(["session.jsonl"]);
    }
    expect(calls).toEqual([true, true]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
