import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SyncService } from "./syncService.js";
import { CLAUDE_PROFILE_MEMO, PinLookupError, PinUnavailableError, blankLaunchPin, launchAccountOf, pinByOf, resumePinOf, sdkResumeAccount, sdkStartAccount } from "./profileShared.js";
import { blankLaunchAccount, buildClaudeResumeCommand, setSyncServiceForTests } from "./daemon.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { claudeProfileDirsPersisted } from "./claudeConfigDirs.js";
import { defaultConfigDir } from "./config/configDir.js";

// A resumed run keeps the pin it was started under. The server's answer for a parked row (pinForResume) can fail, and
// the raw row (getProjectInfo) is read then: it must carry the same flag, or the trigger's pin is taken for a person's,
// whose account may be replaced by the machine's login.
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("resume-pin-"); });
afterEach(async () => { setSyncServiceForTests(null); await claudeProfileDirsPersisted(); home.restore(); });

const row = (extra: Record<string, unknown> = {}) => ({ project_path: null, git_root: null, git_remote_url: null, effort: null, cc_account: "gone", execution_protocol_state: null, ...extra });
/** A sync service whose pin lookup fails and whose raw row says what `raw` says. */
const lookupFails = (raw: Record<string, unknown>) => ({
  pinForResume: async () => null, // what the service answers when the server cannot be asked
  getProjectInfo: async () => row(raw),
  setSessionError: async () => {},
});

describe("the raw read of a conversation's row", () => {
  const service = (result: unknown) => Object.assign(Object.create(SyncService.prototype), { apiToken: "token", client: { query: async () => result } }) as SyncService;

  it("carries the flag that makes its pin a trigger's, and only when it is set", async () => {
    expect((await service({ cc_account: "work", cc_pin_fixed: true }).getProjectInfo("c1"))?.cc_pin_fixed).toBe(true);
    expect((await service({ cc_account: "work", cc_pin_fixed: false }).getProjectInfo("c1"))?.cc_pin_fixed).toBeUndefined();
    expect((await service({ cc_account: "work" }).getProjectInfo("c1"))?.cc_pin_fixed).toBeUndefined();
  });
});

describe("the calls to the server", () => {
  const asked: Array<{ name: string; args: any }> = [];
  const service = (answer: unknown) => Object.assign(Object.create(SyncService.prototype), { apiToken: "token", mutate: async (name: string, args: any) => { asked.push({ name, args }); return answer; } }) as SyncService;

  it("a claim says this daemon honors a trigger's pins, or an older answer would start the run on the wrong account", async () => {
    await service({ _id: "t1" }).claimTask("t1", "daemon-1");
    expect(asked.at(-1)).toMatchObject({ name: "agentTasks:claimTask", args: { task_id: "t1", daemon_id: "daemon-1", run_pins: true } });
  });

  it("the pin answer carries the flag only when the server set it, and the machine's choice likewise", async () => {
    expect(await service({ cc_account: "work", cc_pin_fixed: true }).pinForResume("c1")).toEqual({ cc_account: "work", cc_pin_fixed: true });
    expect(await service({ cc_account: "work", cc_pin_fixed: false, cc_account_auto: true }).pinForResume("c1")).toEqual({ cc_account: "work", cc_account_auto: true });
    expect(await service({ cc_account: null }).pinForResume("c1")).toEqual({ cc_account: null });
  });
});

describe("the pin lookup falling back to the raw row", () => {
  it("reads the trigger's pin there, and who chose it", async () => {
    const pin = await resumePinOf(lookupFails({ cc_pin_fixed: true }) as never, "c1");
    expect(pin).toMatchObject({ cc_account: "gone", cc_pin_fixed: true });
    expect(pinByOf(pin)).toBe("task");
    expect(pinByOf(await resumePinOf(lookupFails({ cc_account_auto: true }) as never, "c1"))).toBe("machine");
    expect(pinByOf(await resumePinOf(lookupFails({}) as never, "c1"))).toBeUndefined();
    expect(await resumePinOf(undefined, "c1")).toBeNull();
  });
});

describe("a resume with the pin lookup failing", () => {
  it("under the tmux resume stops on a trigger's pin the machine cannot launch, and a person's pin still falls back", async () => {
    setSyncServiceForTests(lookupFails({ cc_pin_fixed: true }) as never);
    const resume = (conversationId = "conv1") => buildClaudeResumeCommand({ sessionId: "11111111-2222-3333-4444-555555555555", cwd: home.dir, jsonlPath: `${home.dir}/none.jsonl`, jsonlContent: "", config: null, conversationId });
    await expect(resume()).rejects.toBeInstanceOf(PinUnavailableError);
    setSyncServiceForTests(lookupFails({}) as never);
    expect((await resume()).resumeAccountPrefix).toBe("");
  });

  it("under the SDK start and resume keeps the pin a trigger's", async () => {
    const sync = lookupFails({ cc_pin_fixed: true }) as never;
    expect(await sdkStartAccount(sync, "c1")).toEqual({ account: "gone", accountPinBy: "task" });
    expect(await sdkResumeAccount(sync, "c1", "saved")).toEqual({ account: "gone", pinBy: "task" });
    // Neither lookup answers: the account the session started with stays, and the backend keeps who chose it.
    const dark = { pinForResume: async () => null, getProjectInfo: async () => null } as never;
    expect(await sdkResumeAccount(dark, "c1", "saved")).toEqual({ account: "saved" });
  });
});

describe("a blank launch of a conversation", () => {
  it("takes the server's answer, else the raw row it read, and keeps who chose the pin", async () => {
    const info = { cc_account: "gone", cc_pin_fixed: true };
    expect(await blankLaunchPin({ pinForResume: async () => null } as never, "c1", info)).toEqual({ pin: "gone", pinBy: "task" });
    expect(await blankLaunchPin({ pinForResume: async () => { throw new Error("down"); } } as never, "c1", { cc_account: "m", cc_account_auto: true })).toEqual({ pin: "m", pinBy: "machine" });
    expect(await blankLaunchPin({ pinForResume: async () => ({ cc_account: "server", cc_pin_fixed: true }) } as never, "c1", { cc_account: "raw" })).toEqual({ pin: "server", pinBy: "task" });
    expect(await blankLaunchPin(null, "c1", { cc_account: "p" })).toEqual({ pin: "p", pinBy: "person" });
    expect(await blankLaunchPin(null, "c1", null)).toEqual({ pin: undefined, pinBy: "person" });
  });

  it("stops on a trigger's pin the machine cannot launch, where a person's pin still falls back to the login", async () => {
    const task = await blankLaunchPin(null, "c1", { cc_account: "gone", cc_pin_fixed: true });
    await expect(launchAccountOf("c1", task.pin, () => {}, { pinBy: task.pinBy })).rejects.toBeInstanceOf(PinUnavailableError);
    // The error is written on the session, which a teammate may read: it does not name the account.
    await expect(launchAccountOf("c1", task.pin, () => {}, { pinBy: task.pinBy })).rejects.not.toThrow(/gone/);
    const person = await blankLaunchPin(null, "c1", { cc_account: "gone" });
    expect((await launchAccountOf("c1", person.pin, () => {}, { pinBy: person.pinBy })).prefix).toBe("");
  });
});

describe("a blank launch of a conversation held to a trigger's pin", () => {
  it("stops when the machine cannot launch on it, where a person's pin still falls back to the login", async () => {
    setSyncServiceForTests(lookupFails({ cc_pin_fixed: true }) as never);
    await expect(blankLaunchAccount("conv1")).rejects.toBeInstanceOf(PinUnavailableError);
    setSyncServiceForTests(lookupFails({}) as never);
    expect((await blankLaunchAccount("conv1")).prefix).toBe("");
  });
});

describe("a pin neither read can say", () => {
  const down = { pinForResume: async () => null, getProjectInfo: async () => { throw new Error("down"); } } as never;
  const seenWithNoProfile = (id: string) => require("fs").writeFileSync(require("path").join(defaultConfigDir(), CLAUDE_PROFILE_MEMO), JSON.stringify({ [id]: null }));

  it("is unknown: every resume path stops with a retryable error, never an empty account", async () => {
    await expect(resumePinOf(down, "c1")).rejects.toBeInstanceOf(PinLookupError);
    await expect(blankLaunchPin(down, "c1", undefined)).rejects.toBeInstanceOf(PinLookupError);
    await expect(sdkResumeAccount(down, "c1", "saved")).rejects.toBeInstanceOf(PinLookupError);
    expect(new PinLookupError()).not.toBeInstanceOf(PinUnavailableError); // retryable: a queued message tries again
  });

  it("is the fixed pin this machine last heard, once it has heard one", async () => {
    await resumePinOf(lookupFails({ cc_pin_fixed: true }) as never, "c1");
    expect(pinByOf(await resumePinOf(down, "c1"))).toBe("task");
    expect((await resumePinOf(down, "c1"))?.cc_account).toBe("gone");
  });

  it("leaves a session this machine launched with no profile where main leaves it, on the login", async () => {
    seenWithNoProfile("c2");
    expect(await resumePinOf(down, "c2")).toBeNull();
    expect(await blankLaunchPin(down, "c2", undefined)).toEqual({ pin: undefined, pinBy: "person" });
  });
});

describe("the daemon's own use of the pin lookup", () => {
  const src = require("fs").readFileSync(require("path").join(import.meta.dir, "daemon.ts"), "utf8") as string;
  it("starts and resumes an SDK session through the helpers, and the tmux resume reads the flag off the raw row too", () => {
    expect(src).toContain("await sdkStartAccount(syncServiceRef, conversationId)");
    expect(src).toContain("return sdkResumeAccount(syncService, convId, saved)");
    expect(src).toContain("await blankLaunchPin(syncServiceRef, conversationId, info)");
    expect(src).toContain("(resumePin ? resumePin.cc_pin_fixed : convInfo?.cc_pin_fixed)");
    // A refused start of a trigger's pin tells the session's readers only that the account is unavailable, never which.
    expect(src).toContain('parsed.cc_pin_fixed === true ? "Not started: the account this trigger is pinned to is not saved on this machine"');
    expect(src).toContain("await resumePinOf(syncServiceRef, conversationId, convInfo)");
    // No SDK start or resume asks pinForResume on its own, which is how the flag went missing.
    expect(src).not.toMatch(/const pin = await syncService(Ref\?)?\.pinForResume\(/);
  });
});
