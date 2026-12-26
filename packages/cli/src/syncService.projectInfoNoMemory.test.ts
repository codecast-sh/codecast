// The launch read hands the daemon the session's no-memory flag as the server
// answers it, and only when it is true (an older server's answer has none).
import { expect, it } from "bun:test";
import { SyncService } from "./syncService.js";

function answering(row: Record<string, unknown> | null) {
  const sync = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "t" });
  (sync as any).client = { query: async () => row };
  return sync;
}

it("getProjectInfo carries no_memory when the row has it", async () => {
  expect((await answering({ project_path: "/w", no_memory: true }).getProjectInfo("c1", { strict: true }))?.no_memory).toBe(true);
  expect((await answering({ project_path: "/w", no_memory: false }).getProjectInfo("c1", { strict: true }))?.no_memory).toBeUndefined();
  expect((await answering({ project_path: "/w" }).getProjectInfo("c1", { strict: true }))?.no_memory).toBeUndefined();
});
