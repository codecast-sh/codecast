// A resume, a fork or a backend switch in an SDK host starts through startSdkResumed, which asks the server whether the
// session runs without memory, as every launch does (the first start of the host passes its own answer in).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { NO_MEMORY_LINE } from "@codecast/shared/contracts/noMemoryLaunch";
import { NO_MEMORY_UNKNOWN_TEXT } from "./noMemoryLaunch.js";
import { isolateCodecastDir, type IsolatedCodecastDir } from "./test-helpers/codecastDir.js";
import { cutDaemon } from "./test-helpers/cutDaemon.js";

let dir: IsolatedCodecastDir;
let n = 0;
let conv: string;
beforeEach(() => {
  dir = isolateCodecastDir();
  conv = `sdkresume${process.pid}x${++n}`;
});
afterEach(() => dir.restore());

async function resume(row: unknown, stableMode: string) {
  const started: Array<Record<string, unknown>> = [];
  const cut = await cutDaemon(["startSdkResumed"], {
    syncServiceRef: { getProjectInfo: async () => { if (row instanceof Error) throw row; return row; } },
    log: () => {},
    readConfig: () => ({ stable_mode: stableMode }),
    startClaudeSdkSession: async (o: Record<string, unknown>) => { started.push(o); },
  });
  const asked = { conversationId: conv, sessionId: "s1", cwd: "/p", binary: "claude", binaryArgs: [] };
  const outcome = await cut.startSdkResumed(asked).then(() => "started", (e: Error) => e.message);
  return { started, asked, outcome };
}

describe("a resume in an SDK host", () => {
  test("of a session without memory starts its host with the switches, and the line when no hook prints it", async () => {
    const solo = await resume({ no_memory: true }, "solo");
    expect(solo.started[0].stableEnvVars).toMatchObject({ CODECAST_NO_MEMORY: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    expect(solo.started[0].noMemoryLine).toBeUndefined();
    const off = await resume({ no_memory: true }, "off");
    expect(off.started[0].noMemoryLine).toBe(NO_MEMORY_LINE);
  });

  test("of an ordinary session starts it as it was asked", async () => {
    const { started, asked } = await resume({ no_memory: false }, "solo");
    expect(started).toEqual([asked]);
  });

  test("does not start when the server cannot say and nothing was seen", async () => {
    const { started, outcome } = await resume(new Error("offline"), "solo");
    expect(started).toEqual([]);
    expect(outcome).toBe(NO_MEMORY_UNKNOWN_TEXT);
  });
});
