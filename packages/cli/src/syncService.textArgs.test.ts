// Every write of the daemon's sends its plain text fields clean, whichever method made it.
import { afterEach, describe, expect, test } from "bun:test";
import { setKnownValuesForTest } from "./knownValueRedaction.js";
import { SyncService, withCleanText } from "./syncService.js";

const SHAPED = `ghp_${"a1B2c3D4e5F6".repeat(3)}`; // made up, in a known shape
const KNOWN = "plainlooking-value-0042"; // made up, no shape of its own
const TEXT = `it failed\n${SHAPED}\nand ${KNOWN} too`;

function service() {
  const sync = new SyncService({ convexUrl: "http://localhost:0", userId: "u", authToken: "auth-token-of-the-test-1234" });
  const sent: Array<Record<string, any>> = [];
  (sync as any).client = { mutation: async (_name: string, args: Record<string, any>) => { sent.push(structuredClone(args)); return true; } };
  return { sync, sent };
}

afterEach(() => setKnownValuesForTest(null));

describe("text fields of the daemon's writes", () => {
  const calls: Array<[string, string, (s: SyncService) => Promise<unknown>]> = [
    ["reportCommandRun", "output", (s) => s.reportCommandRun({ decision_id: "d1", state: "failed", exit_code: 1, output: TEXT })],
    ["setSessionError", "error", (s) => s.setSessionError("c1", TEXT, { force: true })],
    ["reportMergeBack", "reason", (s) => s.reportMergeBack({ conversation_id: "c1", state: "failed", reason: TEXT })],
    ["reportCloudPlacementFailure", "error", (s) => s.reportCloudPlacementFailure("c1", undefined, TEXT)],
    ["completeTaskRun", "summary", (s) => s.completeTaskRun("t1", "m1", TEXT)],
    ["failTaskRun", "error", (s) => s.failTaskRun("t1", "m1", TEXT)],
    ["passTaskPrecheck", "message", (s) => s.passTaskPrecheck("t1", "m1", { command: "true", mode: "exit" }, undefined, TEXT)],
  ];
  for (const [name, field, call] of calls) {
    test(`${name} sends a clean ${field}`, async () => {
      setKnownValuesForTest([{ name: "MADE_UP", value: KNOWN }]);
      const { sync, sent } = service();
      await call(sync);
      expect(sent).toHaveLength(1);
      expect(sent[0][field]).toStartWith("it failed\n[redacted:");
      expect(sent[0][field]).not.toContain(SHAPED);
      expect(sent[0][field]).not.toContain(KNOWN);
      expect(sent[0].api_token).toBe("auth-token-of-the-test-1234");
    });
  }

  test("ordinary text and cleared fields go out as they are", async () => {
    const { sync, sent } = service();
    await sync.setSessionError("c1", "Not started: the folder is gone");
    await sync.setSessionError("c1");
    expect(sent[0].error).toBe("Not started: the folder is gone");
    expect(sent[1].error).toBeUndefined();
  });

  test("only the text fields change, and the caller's own object does not", () => {
    const args = { conversation_id: "c1", api_token: SHAPED, error: TEXT, files: ["a.ts"], reason: undefined };
    const clean = withCleanText(args);
    expect(clean).toEqual({ ...args, error: clean.error });
    expect(args.error).toBe(TEXT);
    expect(withCleanText({ seq: 1 })).toEqual({ seq: 1 });
  });
});

test("scheduler writes carry the claim identity through the wire", async () => {
  const { sync, sent } = service();
  const claim = { task_id: "t1", generation: 7, daemon_id: "d1" };
  await sync.sendMessageToSession("c1", "check", "scheduler", undefined, claim);
  await sync.completeTaskRun("t1", "d1", undefined, "c1", undefined, 7);
  expect(sent[0].trigger_claim).toEqual(claim);
  expect(sent[0].origin).toBe("scheduler");
  expect(sent[1].firing_generation).toBe(7);
  await sync.sendMessageToSession("c1", "hello");
  await sync.completeTaskRun("t2", "d1");
  expect(sent[2].trigger_claim).toBeUndefined();
  expect(sent[3].firing_generation).toBeUndefined();
});

test("claim requests opt into identity-bearing delivery", async () => {
  const { sync, sent } = service();
  await sync.claimTask("task", "daemon");
  expect(sent[0].delivery_protocol).toBe("claim-v1");
});
