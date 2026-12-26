import { describe, expect, it } from "bun:test";
import { describeDispatchFailure } from "../dispatchFailureText";

// One wording for the web's failure toast and the phone's failure line.
describe("describeDispatchFailure", () => {
  it("names the action and the server's reason", () => {
    expect(describeDispatchFailure({ action: "sendMessage", args: [], message: "Uncaught Error: Channel is archived" }))
      .toBe("Send message didn't go through — Channel is archived");
  });

  it("names the command a convCommand carries", () => {
    expect(describeDispatchFailure({ action: "convCommand", args: ["id", "resumeSession"], message: "Server Error Uncaught Error: Not authorized at handler (x.ts:1:1)" }))
      .toBe("Resume session didn't go through — you don't have access to that session");
  });

  it("falls back to a plain reason when the message holds none", () => {
    expect(describeDispatchFailure({ action: "archiveThing", args: undefined, message: "" }))
      .toBe("Archive thing didn't go through — rejected by the server");
  });
});
