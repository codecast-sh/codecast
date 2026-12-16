// Child process for daemon.wide-read-resettle.test.ts. The daemon fixes its
// config directory when it loads, and `bun test` shares one module registry
// across files, so the conversation cache the resettle reads can only be
// isolated in a process of its own. The parent sets CODECAST_DIR and HOME to a
// temp directory before this file loads.
//
// argv[2]: "settled" (nothing else happens), "turn" (a new turn starts before
// the resettle's wait ends) or "park" (the session hibernates in that window).
// Prints the statuses sent as JSON.
import * as fs from "node:fs";
import * as path from "node:path";
import { defaultConfigDir } from "../config/configDir.js";
import { publishHookStatus, readFileTailSync, resolveTurnEndStatus, setSyncServiceForTests } from "../daemon.js";
import type { SyncService } from "../syncService.js";
import { pollUntil } from "./pollUntil.js";

const dir = defaultConfigDir();
const mode = process.argv[2];
const sid = "wide-read-resettle";
const conv = "conv-wide-read-resettle";
const now = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const line = (o: object) => JSON.stringify(o) + "\n";
const SUMMARY = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.";

fs.writeFileSync(path.join(dir, "conversations.json"), JSON.stringify({ [sid]: conv }));
fs.mkdirSync(path.join(dir, "thread-state"), { recursive: true });
fs.writeFileSync(path.join(dir, "thread-state", `${sid}.json`), JSON.stringify({ at: now - 3_600_000, status: "dormant" }));
const file = path.join(dir, `${sid}.jsonl`);
fs.writeFileSync(file,
  line({ type: "user", sessionId: sid, timestamp: iso(now - 2 * 3_600_000), message: { role: "user", content: "Why is this classified as needs you?" } }) +
  line({ type: "assistant", sessionId: sid, timestamp: iso(now - 2 * 3_600_000 + 60_000), message: { role: "assistant", content: [{ type: "text", text: "Diagnosed." }], stop_reason: "end_turn" } }) +
  line({ type: "user", isCompactSummary: true, sessionId: sid, timestamp: iso(now - 2000), message: { role: "user", content: `${SUMMARY}\n\n${"s".repeat(30_000)}` } }) +
  Array.from({ length: 40 }, (_, i) => line({ type: "attachment", sessionId: sid, timestamp: iso(now - 1000 + i), attachment: { type: "hook_success", content: "x".repeat(2000) } })).join(""));

const sent: string[] = [];
const sync = {
  updateSessionAgentStatus: async (_conversationId: string, status: string) => {
    sent.push(status);
    return true;
  },
} as unknown as SyncService;
setSyncServiceForTests(sync);

const transcript = { path: file, agentType: "claude" as const };
const settled = resolveTurnEndStatus(sid, transcript, readFileTailSync(file));
publishHookStatus(sync, conv, sid, { status: settled, ts: Date.now() / 1000 }, true);
if (mode === "settled") {
  await pollUntil(() => sent.length >= 2, "the resettle's send", { ms: 10_000 });
} else {
  // Nothing may follow, so this case has to outlast the 3s timer and the read.
  await new Promise((done) => setTimeout(done, 500));
  publishHookStatus(sync, conv, sid, { status: mode === "turn" ? "working" : "hibernated", ts: Date.now() / 1000 }, true);
  await new Promise((done) => setTimeout(done, 4_500));
}
console.log(JSON.stringify(sent));
process.exit(0);
