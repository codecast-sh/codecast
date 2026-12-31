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

  it("names what was refused when it is not a session", () => {
    const refused = (action: string) => describeDispatchFailure({ action, args: [], message: "Uncaught Error: Not authorized" });
    expect(refused("renameTeam")).toBe("Rename team didn't go through — you don't have access to that team");
    expect(refused("updateTask")).toBe("Update task didn't go through — you don't have access to that task");
    // These name a team or a project and change a session.
    expect(refused("setTeamVisibility")).toEndWith("access to that session");
    expect(refused("switchProject")).toEndWith("access to that session");
  });

  it("falls back to a plain reason when the message holds none", () => {
    expect(describeDispatchFailure({ action: "archiveThing", args: undefined, message: "" }))
      .toBe("Archive thing didn't go through — rejected by the server");
  });
});
