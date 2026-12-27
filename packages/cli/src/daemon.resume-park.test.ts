// A conversation whose session cannot be resumed (another process outside
// Codecast runs it, or every resume fails) must stop being retried at full rate:
// each queued message used to resume on its own clock, forever.
import fs from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanupFixtures, fixture } from "./test-helpers/machinePromptFixture";
import { clearPromptHolds, clearResumeFailures, noteResumeFailure, setPendingRedrive, resumeParkRemainingMs, RESUME_PARK_AFTER, RESUME_PARK_MAX_MS } from "./pendingPromptHold";
import { cannotStart, SdkStartError } from "./claudeSdk/startFailure";
import { localAgentClient, sessionCommandOutcome } from "@codecast/shared/contracts";
import { cutDaemon } from "./test-helpers/cutDaemon";
import { ForeignWriterHoldError } from "./foreignSessionWriter";
import { hibernationConcurrencyForTests as daemon } from "./daemon.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";

const codecastDir = isolateCodecastDir();
const realNow = Date.now;
let clock = 1_000_000;

beforeEach(() => {
  clock = 1_000_000;
  Date.now = () => clock;
});
afterEach(() => {
  Date.now = realNow;
  cleanupFixtures();
  clearPromptHolds();
});
afterAll(() => codecastDir.restore());

const WRITER = "another program is running this session (pid 700)";

describe("the failed-resume count", () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const fail = (cause = WRITER) => noteResumeFailure("conv", cause, log);
  beforeEach(() => { lines.length = 0; });

  test("parks after RESUME_PARK_AFTER in a row, then doubles the wait up to the cap", () => {
    for (let i = 1; i < RESUME_PARK_AFTER; i++) expect(fail()).toBe(0);
    const waits = Array.from({ length: 7 }, () => fail());
    expect(waits).toEqual([2, 4, 8, 16, 30, 30, 30].map((minutes) => minutes * 60_000));
    expect(waits.at(-1)).toBe(RESUME_PARK_MAX_MS);
  });

  test("logs the park once, a changed cause once, and the recovery once", () => {
    for (let i = 0; i < 20; i++) fail();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(WRITER);
    for (let i = 0; i < 3; i++) fail("resume and repair failed");
    expect(lines).toHaveLength(2);
    clearResumeFailures("conv", log);
    clearResumeFailures("conv", log);
    expect(lines).toHaveLength(3);
    expect(resumeParkRemainingMs("conv")).toBe(0);
  });

  test("a success before the threshold resets the count and logs nothing", () => {
    for (let i = 1; i < RESUME_PARK_AFTER; i++) fail();
    clearResumeFailures("conv", log);
    for (let i = 1; i < RESUME_PARK_AFTER; i++) expect(fail()).toBe(0);
    expect(lines).toHaveLength(0);
  });
});

// Drives the real scan, delivery and retry code lifted out of daemon.ts.
function unresumable(resume: () => Promise<boolean>) {
  const f = fixture();
  let resumes = 0;
  f.hooks.live = () => ({ tmuxTarget: null, proc: null });
  f.hooks.resume = () => { resumes++; return resume(); };
  f.hooks.repair = async () => false;
  const queued = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ _id: `msg-${from + i}`, content: "continue" }));
  return { f, queued, resumes: () => resumes };
}

const foreignWriter = () => Promise.reject(new ForeignWriterHoldError({ pid: 700, ppid: 1, tty: "ttys009", args: "claude --resume sid" }, "pid 700"));

describe("delivery into a conversation that cannot be resumed", () => {
  for (const [name, resume, reason] of [
    ["another process runs the session", foreignWriter, WRITER],
    ["resume and repair keep failing", async () => false, "resuming this session keeps failing"],
  ] as const) {
    test(`${name}: parked after ${RESUME_PARK_AFTER} attempts, one probe per wait`, async () => {
      const { f, queued, resumes } = unresumable(resume);
      await f.scan(queued(0, 8));
      expect(resumes()).toBe(RESUME_PARK_AFTER);
      // The message that hit the threshold, and those skipped behind it, go back with the reason and no timer of their own.
      expect(f.holds.filter((hold: { holdReason?: string }) => hold.holdReason === reason).map((hold: { id: string }) => hold.id)).toEqual(["msg-4", "msg-5", "msg-6", "msg-7"]);
      expect(f.deps.messageRetryTimers.has("msg-4")).toBe(false);

      await f.scan(queued(4, 8));
      expect(resumes()).toBe(RESUME_PARK_AFTER);

      clock += 2 * 60_000;
      await f.scan(queued(4, 8));
      expect(resumes()).toBe(RESUME_PARK_AFTER + 1);
      expect(resumeParkRemainingMs("conv")).toBe(4 * 60_000);
    }, 30_000); // loads the delivery path: 5 s is not enough on a busy machine
  }

  test("a message queued during a park is given the cause, once", async () => {
    const { f, queued, resumes } = unresumable(foreignWriter);
    await f.scan(queued(0, RESUME_PARK_AFTER));
    f.holds.length = 0;
    const late = { _id: "late", content: "continue" };
    await f.scan([late]);
    await Bun.sleep(0);
    expect(f.holds).toEqual([{ id: "late", holdReason: WRITER }]);

    await f.scan([{ ...late, delivery_disposition_reason: WRITER }]);
    await f.scan([{ _id: "explained", content: "continue", delivery_disposition_reason: "waiting for terminal input confirmation" }]);
    await Bun.sleep(0);
    expect(f.holds).toHaveLength(1);
    expect(resumes()).toBe(RESUME_PARK_AFTER);
  });

  test("a row still being delivered is left to its own attempt", async () => {
    const { f, queued } = unresumable(foreignWriter);
    await f.scan(queued(0, RESUME_PARK_AFTER));
    f.holds.length = 0;
    f.deps.messagesInFlight.set("busy", { ts: clock, conversationId: "conv", owner: {} });
    await f.scan([{ _id: "busy", content: "continue" }]);
    await Bun.sleep(0);
    f.deps.messagesInFlight.delete("busy");
    expect(f.holds).toEqual([]);
  });

  test("Send anyway goes through a parked conversation", async () => {
    const { f, queued, resumes } = unresumable(foreignWriter);
    await f.scan(queued(0, RESUME_PARK_AFTER));
    await f.scan([{ _id: "forced", content: "continue", delivery_force: true }]);
    expect(resumes()).toBe(RESUME_PARK_AFTER + 1);
  });

  test("a successful delivery resets the count", async () => {
    let answers = false;
    const { f, queued, resumes } = unresumable(async () => answers || foreignWriter());
    await f.scan(queued(0, RESUME_PARK_AFTER));
    answers = true;
    clock += 2 * 60_000;
    await f.scan(queued(RESUME_PARK_AFTER, 1));
    expect(resumeParkRemainingMs("conv")).toBe(0);
    answers = false;
    await f.scan(queued(10, RESUME_PARK_AFTER - 1));
    expect(resumes()).toBe(RESUME_PARK_AFTER * 2);
    expect(resumeParkRemainingMs("conv")).toBe(0);
  });
});

test("a good start after a park sends what waited behind it, at once", () => {
  let scans = 0;
  setPendingRedrive(() => { scans++; });
  noteResumeFailure("conv", WRITER, () => {});
  clearResumeFailures("conv", () => {});
  expect(scans).toBe(0);
  for (let i = 0; i < RESUME_PARK_AFTER; i++) noteResumeFailure("conv", WRITER, () => {});
  clearResumeFailures("conv", () => {});
  setPendingRedrive(null);
  expect(scans).toBe(1);
});

describe("delivery into an SDK session that cannot start", () => {
  const CAUSE = "the wrapper is broken";
  // The backend counts its own failed starts; its side is tested in claudeSdk/backend.test.ts.
  function unstartable() {
    const tried: string[] = [];
    const f = fixture("tmux", true, {
      owns: () => true, specFor: () => ({}), sessionFor: () => undefined, isRunning: () => true,
      deliver: async (_conv: string, id: string) => {
        tried.push(id);
        noteResumeFailure("conv", CAUSE, () => {});
        throw new SdkStartError(CAUSE);
      },
    });
    return { f, tried };
  }
  const queued = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ _id: `msg-${from + i}`, content: "continue" }));

  test("a machine's messages wait with the cause; a person's new one is tried once, then waits too", async () => {
    const { f, tried } = unstartable();
    await f.scan(queued(0, 8));
    expect(tried).toHaveLength(RESUME_PARK_AFTER);
    expect(f.holds.map((hold: { id: string; holdReason?: string }) => [hold.id, hold.holdReason])).toEqual(["msg-4", "msg-5", "msg-6", "msg-7"].map((id) => [id, CAUSE]));
    expect(f.deps.messageRetryTimers.has("msg-4")).toBe(false);

    const typed = { _id: "typed", content: "are you there", human: true };
    await f.scan([typed]);
    expect(tried.at(-1)).toBe("typed");
    expect(f.holds.at(-1)).toMatchObject({ id: "typed", holdReason: CAUSE });
    await f.scan([{ ...typed, delivery_disposition_reason: CAUSE }]);
    await f.scan([{ _id: "older", content: "hello", human: true, retry_count: 2 }]);
    expect(tried).toHaveLength(RESUME_PARK_AFTER + 1);

    clock += resumeParkRemainingMs("conv");
    await f.scan([{ ...typed, delivery_disposition_reason: CAUSE }]);
    expect(tried).toHaveLength(RESUME_PARK_AFTER + 2);
  }, 30_000);
});

test("Resume and Restart of an SDK session that cannot start leave what the person is told on it, never the raw reason", async () => {
  const shown: string[] = [];
  const forced: boolean[] = [];
  const answers: Array<string | undefined> = [];
  const results: Array<string | undefined> = [];
  let owner: string | null = "this-machine";
  let running: boolean | null = false;
  let fails: (() => Error) | null = () => new SdkStartError("Claude is signed out on this machine", "exited with code 1\nInvalid API key");
  const cut = await cutDaemon(["executeRemoteCommand", "showStartRefusal"], {
    USER_RESUME: {}, deviceId: () => "this-machine", agentRunsHere: async () => running, codexAppServerInstance: null, claudeProfileProblem: async () => undefined,
    folderFetchFailures: { forgetConversation: () => {} }, markLaunched: () => {}, backendSwitchHeld: () => false,
    cloudAgents: { forConversation: () => null }, log: () => {}, commandLogContext: () => "", processedCommandIds: new Set(), OUTCOME_LOGGED_COMMANDS: new Set(),
    takePrimedClaim: async () => ({ claimed: true }), dropClaim: () => {}, holdClaim: () => {}, logConvexFailure: () => {}, clearConversationDeliveryAndResumeState: async () => {},
    claudeSdkBackend: { ownsIn: async () => true, ensure: async () => { if (fails) throw fails(); return {}; }, sessionFor: () => "sid", specFor: () => ({ cwd: "/w" }) },
    bindSdkSession: async () => {},
    syncServiceRef: { getConversationOwner: async () => owner, setSessionError: async (_: string, error: string, opts?: { force?: boolean }) => { shown.push(error); forced.push(!!opts?.force); } },
    postCommandResult: async (_site: string, _token: string, _id: string, result?: string, error?: string) => { answers.push(error); results.push(result); },
  });
  const press = () => cut.executeRemoteCommand("cmd", "resume_session", { convex_url: "https://x.convex.cloud", auth_token: "t" },
    JSON.stringify({ session_id: "sid", conversation_id: "conv", agent_type: "claude_code", project_path: "/w" }));
  await press();
  // A missing folder's refusal is not always shown by the lookup that made it.
  fails = () => new SdkStartError("its folder /w is not on this machine", "no folder", "The session's folder /w isn't on this machine.");
  await press();
  fails = () => new Error("may not be resumed now");
  await press();
  expect(shown).toEqual([cannotStart("Claude is signed out on this machine"), "The session's folder /w isn't on this machine.", "Could not resume the Claude SDK session: may not be resumed now"]);
  expect(answers).toEqual(shown);
  // The server drops an unforced error from a session that beat lately, and a parked one still beats.
  expect(forced).toEqual([true, true, true]);

  // The gates before the start read the owner too, but let it through when that read fails or the
  // session moves meanwhile. It may be running fine on its own machine.
  owner = "other-machine";
  fails = () => new SdkStartError("its folder /w is not on this machine", "no folder", "The session's folder /w isn't on this machine.");
  await press();
  expect(answers).toHaveLength(4);
  expect(shown).toHaveLength(3);
  // A session that runs keeps a clean face; one whose host is up but slow to answer is left to the server.
  owner = "this-machine";
  running = true;
  fails = () => new Error("Claude SDK host 7 for sid is running but not answering: timeout");
  await press();
  expect(answers.at(-1)).toContain("not answering");
  expect(shown).toHaveLength(3);
  running = null;
  await press();
  expect(forced.splice(3)).toEqual([false]);
  shown.splice(3);
  running = false;
  // No known owner: the server decides by the heartbeat.
  owner = null;
  await press();
  expect(shown).toHaveLength(4);
  expect(forced.at(-1)).toBe(false);

  // A start that worked reads as one to `cast wake` and the web.
  fails = null;
  await press();
  expect(sessionCommandOutcome({ command: "resume_session", executed_at: 1, result: results.at(-1), error: answers.at(-1) })).toEqual({ state: "succeeded", message: "resumed" });
});

test("the SDK backend's own refusals go through the same owner check", () => {
  const source = fs.readFileSync(new URL("./daemon.ts", import.meta.url), "utf8");
  expect(source).toContain("unableToStart: (convId, told) => void showSdkStartRefusal(convId, told),");
  expect(source).toContain("void showSdkStartRefusal(convId, claudeTooOld(version, minimum));");
  expect(source).toContain("refuseResumeNoLocalCheckout(sessionId, convId, cwd, { stopped: true })");
});

test("a missing agent is told on a parked session, never on one that still runs", async () => {
  const refuse = async (running: boolean) => {
    const asked: unknown[][] = [];
    const shown: unknown[][] = [];
    const cut = await cutDaemon(["refuseMissingAgent", "showStartRefusal"], {
      log: () => {}, logConvexFailure: () => {}, codexAppServerInstance: null, claudeMissingError: async () => "Claude Code is not installed.",
      deviceId: () => "this-machine", agentRunsHere: async (...args: unknown[]) => { asked.push(args); return running; },
      syncServiceRef: { getConversationOwner: async () => "this-machine", setSessionError: async (...args: unknown[]) => { shown.push(args); } },
    });
    expect(await cut.refuseMissingAgent("claude", "resume_session", "conv", "sid")).toBe("Claude Code is not installed.");
    expect(asked).toEqual([["conv", "sid"]]);
    return shown;
  };
  expect(await refuse(false)).toEqual([["conv", "Claude Code is not installed.", { force: true }]]);
  expect(await refuse(true)).toEqual([]);
});

// Antigravity was started on a Mac without `agy`: the start read as a success and nothing said why it never ran (jx7c1d9, 2026-12-27).
test("every agent launched by name is refused on a machine without its CLI, and told", async () => {
  for (const agent of ["antigravity", "grok", "cursor", "opencode", "pi", "muse"] as const) {
    const shown: unknown[][] = [];
    const cut = await cutDaemon(["refuseMissingAgent", "showStartRefusal"], {
      log: () => {}, logConvexFailure: () => {}, codexAppServerInstance: null, localAgentClient,
      agentMissingError: async (a: { binary: string }) => `${a.binary} is not installed.`,
      deviceId: () => "this-machine", agentRunsHere: async () => false,
      syncServiceRef: { getConversationOwner: async () => "this-machine", setSessionError: async (...args: unknown[]) => { shown.push(args); } },
    });
    const told = `${localAgentClient(agent).binary} is not installed.`;
    expect(await cut.refuseMissingAgent(agent, "start_session", "conv")).toBe(told);
    expect(shown).toEqual([["conv", told, { force: true }]]);
  }
});

describe("a resume refused because its folder is not here", () => {
  for (const remote of [null, "git@github.com:acme/app.git"]) {
    const refuse = async (owner: string | null, runsHere: () => Promise<boolean> = async () => false) => {
      const shown: Array<{ error?: string; force: boolean }> = [];
      const cut = await cutDaemon(["refuseResumeNoLocalCheckout", "showStartRefusal"], {
        log: () => {}, logConvexFailure: () => {}, agentRunsHere: runsHere, deviceId: () => "this-machine", folderFetchFailure: () => undefined, remakeFailure: () => undefined,
        syncServiceRef: {
          getConversationOwner: async () => owner, getProjectInfo: async () => ({ git_remote_url: remote }),
          setSessionError: async (_: string, error?: string, opts?: { force?: boolean }) => { shown.push({ error, force: !!opts?.force }); },
        },
      });
      return { told: await cut.refuseResumeNoLocalCheckout("sid", "conv", "/tmp/gone/work") as string, shown };
    };
    const kind = remote ? "with a repository to clone" : "with no repository";

    test(`${kind}: the machine that owns the session always shows why, even while its parked session beats`, async () => {
      const { told, shown } = await refuse("this-machine");
      expect(told).toContain("/tmp/gone/work");
      expect(shown).toEqual([{ error: told, force: true }]);
    });

    test(`${kind}: a session still running here never shows it, and the server decides when that is not known`, async () => {
      expect((await refuse("this-machine", async () => true)).shown).toEqual([]);
      expect((await refuse("this-machine", async () => { throw new Error("ps gave no answer"); })).shown.map((s) => s.force)).toEqual([false]);
    });

    test(`${kind}: a machine that does not own it never overrides the one that may be running it`, async () => {
      expect((await refuse("other-machine")).shown).toEqual([]);
      expect((await refuse(null)).shown.map((s) => s.force)).toEqual([false]);
    });
  }
});

describe("a resume a person asked for", () => {
  afterEach(() => daemon.setResumeInner(null));
  for (const userInitiated of [true, false]) {
    test(userInitiated ? "unparks the conversation when it succeeds" : "is the only kind that unparks: an automatic one does not", async () => {
      for (let i = 0; i < RESUME_PARK_AFTER; i++) noteResumeFailure("conv", WRITER, () => {});
      daemon.setResumeInner(async () => true);
      // No park stamp to clear, so nothing is left queued for other test files.
      daemon.hibernationStampCleared.set("park-test-session", "conv");
      expect(await daemon.autoResumeSession("park-test-session", "", {}, undefined, "conv", "claude", { userInitiated })).toBe(true);
      expect(resumeParkRemainingMs("conv") === 0).toBe(userInitiated);
    });
  }
});
