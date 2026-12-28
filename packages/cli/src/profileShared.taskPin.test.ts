import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { PinUnavailableError, launchAccountOf, launchesOnPin } from "./profileShared.js";
import { ClaudeProfileUnavailableError, claudeProfileLaunch } from "./claudeProfileLaunch.js";
import { UndeliverableMessageError } from "./terminalHold.js";
import { type IsolatedCodecastDir, isolateCodecastDir } from "./test-helpers/codecastDir.js";
import { claudeProfileDirsPersisted } from "./claudeConfigDirs.js";

// The profile registry writes its file after the call that asked, so the folder is removed once that write has landed.
let home: IsolatedCodecastDir;
beforeEach(() => { home = isolateCodecastDir("task-pin-"); });
afterEach(async () => { await claudeProfileDirsPersisted(); home.restore(); });

// A resume of a trigger's run reads its pin from the server (cc_pin_fixed). An account this machine cannot launch on
// stops the resume: without it the launch lands on the keychain login, a choice about who pays nobody made.
describe("a resume under a trigger's pin", () => {
  it("fails when the pinned account cannot launch here, and a person's pin still falls back", async () => {
    await expect(launchAccountOf(undefined, "gone", undefined, { pinBy: "task" })).rejects.toThrow(/account this trigger is pinned to is signed out on this machine.*who pays/);
    expect(await launchAccountOf(undefined, "gone", undefined, { pinBy: "person" })).toEqual({ prefix: "", account: undefined });
  });

  it("an unpinned resume is not a pin and launches as before", async () => {
    expect(await launchAccountOf(undefined, undefined, undefined, { pinBy: "task" })).toEqual({ prefix: "", account: undefined });
  });

  it("fails as an error a reply stops on, never one it retries in silence: for an account and for a profile", async () => {
    const account = await launchAccountOf(undefined, "gone", undefined, { pinBy: "task" }).catch((e) => e);
    expect(account).toBeInstanceOf(PinUnavailableError);
    expect(account).toBeInstanceOf(UndeliverableMessageError);
    const profile = await claudeProfileLaunch({ id: "pin-test-absent" }).catch((e) => e);
    expect(profile).toBeInstanceOf(ClaudeProfileUnavailableError);
    expect(profile).toBeInstanceOf(UndeliverableMessageError);
  });
});

describe("whether a launch runs on the pinned account", () => {
  it("compares the saved account that runs, and takes neither the machine's own login nor an empty launch for it", () => {
    expect(launchesOnPin({ prefix: "WORK; ", account: "work", profile: "work" }, "work")).toBe(true);
    expect(launchesOnPin({ prefix: "STORE; ", account: "+fleet", profile: "pool-copy" }, "pool-copy")).toBe(true);
    expect(launchesOnPin({ prefix: "STORE; ", account: "+fleet", profile: "pool-other" }, "pool-copy")).toBe(false);
    expect(launchesOnPin({ prefix: "UNSET; ", account: undefined, profile: "work" }, "work")).toBe(false);
    expect(launchesOnPin({ prefix: "", account: "work", profile: "work" }, "work")).toBe(false);
  });
});
