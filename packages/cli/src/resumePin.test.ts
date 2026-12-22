import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SyncService } from "./syncService.js";
import { PinUnavailableError, pinByOf, resumePinOf, sdkResumeAccount, sdkStartAccount } from "./profileShared.js";
import { buildClaudeResumeCommand, setSyncServiceForTests } from "./daemon.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { claudeProfileDirsPersisted } from "./claudeConfigDirs.js";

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

describe("the daemon's own use of the pin lookup", () => {
  const src = require("fs").readFileSync(require("path").join(import.meta.dir, "daemon.ts"), "utf8") as string;
  it("starts and resumes an SDK session through the helpers, and the tmux resume reads the flag off the raw row too", () => {
    expect(src).toContain("await sdkStartAccount(syncServiceRef, conversationId)");
    expect(src).toContain("return sdkResumeAccount(syncService, convId, saved)");
    expect(src).toContain("(resumePin ? resumePin.cc_pin_fixed : convInfo?.cc_pin_fixed)");
    // No SDK start or resume asks pinForResume on its own, which is how the flag went missing.
    expect(src).not.toMatch(/const pin = await syncService(Ref\?)?\.pinForResume\(/);
  });
});
