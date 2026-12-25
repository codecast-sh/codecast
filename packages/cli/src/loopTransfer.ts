import * as fs from "node:fs";
import * as path from "node:path";
import { writeFileAtomicAsync } from "./fsAtomic.js";
import { hostProcessAlive } from "./claudeSdk/client.js";

export type LoopTicket = {
  conversation_id: string; session_id: string; device_id: string;
  armed_at: number; wakeup_at: number; prompt: string;
};
export type LoopOwner = { pid: number; sessionId: string };
type Entry = { ticket: LoopTicket; owner: LoopOwner; transcript: string; size: number };
type Submit = (ticket: LoopTicket, probe: boolean) => Promise<"ready" | "scheduled" | "stale">;

// Keep a write-ahead record between the last idle check and the scheduler's
// acknowledgement. A crash on either side of the stop leaves the same record.
// A live host still owns its timer. A stopped one cannot fire it again.
export class LoopTransfers {
  private draining = false;
  constructor(private dir: string, private submit: Submit, private alive = hostProcessAlive) {}

  async prepare(entry: Entry) {
    if (await this.submit(entry.ticket, true) !== "ready") return false;
    await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(this.dir, `${encodeURIComponent(entry.ticket.conversation_id)}-${entry.ticket.armed_at}.json`);
    await writeFileAtomicAsync(file, JSON.stringify(entry), { sync: true });
    return true;
  }

  async drain(report: (message: string) => void) {
    if (this.draining) return;
    this.draining = true;
    try {
      const names = await fs.promises.readdir(this.dir).catch((err) => {
        if (err.code !== "ENOENT") throw err;
        return [] as string[];
      });
      for (const name of names.filter(n => n.endsWith(".json"))) {
        try {
          const file = path.join(this.dir, name);
          const entry: Entry = JSON.parse(await fs.promises.readFile(file, "utf8"));
          const { owner, ticket, transcript, size } = entry;
          if (await this.alive(owner.pid, owner.sessionId)) continue;
          // A native fire or a new arm while the daemon was away supersedes this ticket.
          if (!await superseded(transcript, size, ticket.session_id)) {
            const result = await this.submit(ticket, false);
            if (result !== "scheduled" && result !== "stale") continue;
          }
          await fs.promises.unlink(file);
        } catch (err) { report(String(err)); }
      }
    } finally { this.draining = false; }
  }
}

async function superseded(file: string, size: number, sessionId: string) {
  const stat = await fs.promises.stat(file);
  if (stat.size < size) throw new Error("Loop transcript shortened");
  if (stat.size === size) return false;
  const { createInterface } = await import("node:readline");
  const stream = fs.createReadStream(file, { start: size });
  try {
    for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.sessionId && row.sessionId !== sessionId) continue;
      if (row.type === "system" && row.subtype === "scheduled_task_fire") return true;
      if (row.type === "assistant" && Array.isArray(row.message?.content) &&
        row.message.content.some((b: { type: string; name: string }) => b.type === "tool_use" && b.name === "ScheduleWakeup")) return true;
    }
    return false;
  } finally { stream.destroy(); }
}
