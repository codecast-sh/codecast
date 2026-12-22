import { describe, expect, it } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { launchAccountOf } from "./profileShared.js";
import { pointCodecastDir } from "./test-helpers/codecastDir.js";

// A resume of a trigger's run reads its pin from the server (cc_pin_fixed). An account this machine cannot launch on
// stops the resume: without it the launch lands on the keychain login, a choice about who pays nobody made.
describe("a resume under a trigger's pin", () => {
  it("fails when the pinned account cannot launch here, and a person's pin still falls back", async () => {
    pointCodecastDir(fs.mkdtempSync(path.join(os.tmpdir(), "task-pin-")));
    await expect(launchAccountOf(undefined, "gone", undefined, { pinBy: "task" })).rejects.toThrow(/Account "gone" is signed out on this machine.*who pays/);
    expect(await launchAccountOf(undefined, "gone", undefined, { pinBy: "person" })).toEqual({ prefix: "", account: undefined });
  });

  it("an unpinned resume is not a pin and launches as before", async () => {
    pointCodecastDir(fs.mkdtempSync(path.join(os.tmpdir(), "task-pin-")));
    expect(await launchAccountOf(undefined, undefined, undefined, { pinBy: "task" })).toEqual({ prefix: "", account: undefined });
  });
});
