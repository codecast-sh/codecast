import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import "./test-helpers/noFileWriter.js";
import { strictStub } from "./test-helpers/strictStub.js";

// The gate that holds a deleted session's transcript back (temporaryTombstones.ts) is loaded the moment a transcript is read. A module that
// cannot be loaded gates nothing: an ordinary session still syncs, since the gate is only worth anything while it works.
mock.module("./temporaryTombstones.js", () => { throw new Error("chunk missing"); });
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-gate-import-"));
process.env.HOME = path.join(scratch, "home");
const d = await import("./daemon.js");
beforeAll(() => d.setActiveConfigForTests({ sync_mode: "all" } as any));
afterAll(() => { d.setActiveConfigForTests(null); fs.rmSync(scratch, { recursive: true, force: true }); });

test("an ordinary session syncs when the gate cannot be loaded", async () => {
  const id = randomUUID();
  const file = path.join(scratch, "p", `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({ parentUuid: null, type: "user", cwd: "/w", sessionId: id, message: { role: "user", content: "hi" }, uuid: "u1", timestamp: new Date().toISOString() }) + "\n");
  const calls: string[] = [];
  const server = new Proxy({} as any, { get: (_t, m) => (typeof m === "symbol" || m === "then" ? undefined : async () => { calls.push(String(m)); return m === "createConversation" ? "c" : undefined; }) });
  const queue = strictStub<any>("RetryQueue", { getPendingOperations: () => [], hasPendingConversation: () => false, add: () => "queued" });
  await d.processSessionFile(file, id, "/w", server, "user", undefined, {}, queue, {}, {}, () => {});
  expect(calls).toContain("createConversation");
});
