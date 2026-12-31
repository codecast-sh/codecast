import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { deviceId } from "./remote/device.js";
import { SyncService } from "./syncService.js";
import { PinUnavailableError, blankLaunchPin, launchAccountOf, pinByOf, rememberFixedPin, resumePinOf, sdkResumeAccount, sdkStartAccount } from "./profileShared.js";
import { blankLaunchAccount, buildClaudeResumeCommand, setSyncServiceForTests } from "./daemon.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { loadScaledMs } from "./test-helpers/machineLoad.js";
import { claudeProfileDirsPersisted } from "./claudeConfigDirs.js";

// The resume tests read the real daemon's launch path, which takes seconds on a busy machine.
setDefaultTimeout(loadScaledMs(20_000));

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
    // And which machine asks: a trigger moved to another since the poll stays due for that one.
    expect(asked.at(-1)).toMatchObject({ name: "agentTasks:claimTask", args: { task_id: "t1", daemon_id: "daemon-1", device_id: deviceId(), run_pins: true, profile_pins: true, codex_profile_runs: true } });
  });

  it("the poll says so too, or an older answer would leave out the triggers only it can run", async () => {
    let args: any;
    const svc = Object.assign(Object.create(SyncService.prototype), { apiToken: "token", client: { query: async (_n: string, a: any) => { args = a; return []; } } }) as SyncService;
    await svc.getDueTasks(10);
    expect(args).toMatchObject({ limit: 10, run_pins: true, profile_pins: true, codex_profile_runs: true });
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
    // Neither lookup answers for a run the machine remembers no pin for: the account the session started with stays, and the backend keeps who chose it.
    const dark = { pinForResume: async () => null, getProjectInfo: async () => null } as never;
    expect(await sdkResumeAccount(dark, "never-pinned", "saved")).toEqual({ account: "saved" });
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

  it("is the fixed pin this machine heard before, so every resume path keeps it a trigger's", async () => {
    await resumePinOf(lookupFails({ cc_pin_fixed: true }) as never, "c1");
    expect(pinByOf(await resumePinOf(down, "c1"))).toBe("task");
    expect(await blankLaunchPin(down, "c1", undefined)).toEqual({ pin: "gone", pinBy: "task" });
    expect(await sdkResumeAccount(down, "c1", "saved")).toEqual({ account: "gone", pinBy: "task" });
    expect(await sdkStartAccount(down, "c1")).toEqual({ account: "gone", accountPinBy: "task" }); // the backend switch starts it as the trigger's too
  });

  it("is the fixed pin the machine remembers from registering the run, before any read of the server", async () => {
    await rememberFixedPin("run-conv", { account: "work" });
    expect(await resumePinOf(down, "run-conv")).toEqual({ cc_account: "work", cc_pin_fixed: true });
  });

  it("is not the pin of a run a person has since moved: a read that says it is not fixed clears what the machine remembered", async () => {
    await rememberFixedPin("moved-conv", { account: "work" });
    const moved = { pinForResume: async () => ({ cc_account: "spare", cc_account_auto: true }), getProjectInfo: async () => null } as never;
    expect((await resumePinOf(moved, "moved-conv"))?.cc_account).toBe("spare");
    expect(await resumePinOf(down, "moved-conv")).toBeNull();
  });

  it("is the remembered fixed pin even when the server answers with no row, and none for a run it remembers nothing of", async () => {
    await rememberFixedPin("nullrow-conv", { account: "work" });
    const noRow = { pinForResume: async () => null, getProjectInfo: async () => null } as never;
    expect(await resumePinOf(noRow, "nullrow-conv")).toEqual({ cc_account: "work", cc_pin_fixed: true });
    expect(await resumePinOf(noRow, "nullrow-conv", null)).toEqual({ cc_account: "work", cc_pin_fixed: true });
    expect(await resumePinOf(noRow, "never-pinned-conv")).toBeNull();
  });

  it("is the profile a run was registered on, in the profile memo, and never an account of that name", async () => {
    await rememberFixedPin("profiled-conv", { profile: "claude-go" });
    expect(await resumePinOf(down, "profiled-conv")).toBeNull();
    const { conversationClaudeProfile } = await import("./claudeProfileLaunch.js");
    expect(await conversationClaudeProfile(down, "profiled-conv")).toEqual({ id: "claude-go" });
  });

  it("is none for a conversation the machine remembers no pin for, as an ordinary session always was", async () => {
    expect(await resumePinOf(down, "other")).toBeNull();
    expect(await blankLaunchPin(down, "other", undefined)).toEqual({ pin: undefined, pinBy: "person" });
    expect(await sdkResumeAccount(down, "other", "saved")).toEqual({ account: "saved" });
  });
});

describe("who chose the pin an SDK session resumes on", () => {
  const answering = (row: Record<string, unknown>) => ({ pinForResume: async () => row, getProjectInfo: async () => null }) as never;

  it("says a person when the server answers with an account nobody else chose, so a held machine choice is not kept", async () => {
    expect(await sdkResumeAccount(answering({ cc_account: "work" }), "c1", "saved")).toEqual({ account: "work", pinBy: "person" });
    expect(await sdkResumeAccount(answering({ cc_account: "work", cc_account_auto: true }), "c1", "saved")).toEqual({ account: "work", pinBy: "machine" });
    expect(await sdkResumeAccount(answering({ cc_account: "work", cc_pin_fixed: true }), "c1", "saved")).toEqual({ account: "work", pinBy: "task" });
  });

  it("names no one when the server could not be asked, so the pin the session started with is kept", async () => {
    const down = { pinForResume: async () => null, getProjectInfo: async () => { throw new Error("down"); } } as never;
    expect(await sdkResumeAccount(down, "unseen-conv", "saved")).toEqual({ account: "saved" });
  });

  it("reads the start_session args of a trigger's run as the trigger's, which pinByOf takes off the args as they come", () => {
    expect(pinByOf({ cc_account: "work", cc_pin_fixed: true, cc_account_auto: true })).toBe("task");
    expect(pinByOf({ cc_account: "work", cc_account_auto: true })).toBe("machine");
    expect(pinByOf({ cc_account: "work" })).toBeUndefined();
  });
});

describe("the daemon's own use of the pin lookup", () => {
  const read = (file: string) => require("fs").readFileSync(require("path").join(import.meta.dir, file), "utf8") as string;
  const src = read("daemon.ts");
  it("starts and resumes an SDK session through the helpers, and the tmux resume reads the flag off the raw row too", () => {
    expect(src).toContain("account: (c: string) => sdkStartAccount(syncServiceRef, c),");
    expect(src).toContain("return sdkResumeAccount(syncService, convId, saved)");
    expect(src).toContain("await blankLaunchPin(syncServiceRef, conversationId, info)");
    expect(src).toContain("(resumePin ? resumePin.cc_pin_fixed : convInfo?.cc_pin_fixed)");
    expect(src).toContain("await resumePinOf(syncServiceRef, conversationId, convInfo)");
    // start_session reads who chose the pin off its args, for the tmux start and the SDK start alike.
    expect(src).toContain('{ pinBy: pinByOf(parsed) ?? "person" }');
    expect(src).toContain("accountPinBy: pinByOf(parsed),");
    // The backend switch and a fork start the SDK session with what sdkStartAccount said (account and who chose it), and the start hands both to the backend.
    expect(read("claudeSdk/forkHost.ts")).toContain("...account,\n    claudeProfile: profile ?? undefined,");
    expect(src).toContain("claudeSdkBackend.start(o.conversationId, spec, o.account, o.accountPinBy)");
    // No SDK start or resume asks pinForResume on its own, which is how the flag went missing.
    for (const file of [src, read("claudeSdk/forkHost.ts")]) expect(file).not.toMatch(/pin = await (syncService(Ref\?)?|d)\.pin(ForResume)?\(/);
  });
});
