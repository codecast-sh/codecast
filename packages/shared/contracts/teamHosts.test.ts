import { describe, expect, test } from "bun:test";
import { formatTeamHostMarker, parseTeamHostMarker, pickLinuxUser, teamMachineGitIdentity } from "./teamHosts";

describe("pickLinuxUser", () => {
  test("GitHub login first, then the email's name, lowercased into a valid login", () => {
    expect(pickLinuxUser({ github: "JasonBenn" }, [])).toBe("jasonbenn");
    expect(pickLinuxUser({ email: "Cam.Smith@union.ai" }, [])).toBe("camsmith");
    expect(pickLinuxUser({ name: "42 Samvit R" }, [])).toBe("member");
    // A person who hides their address is never named by the part before its @.
    expect(pickLinuxUser({ email: "Cam.Smith@union.ai", hide_email: true }, [])).toBe("member");
    expect(pickLinuxUser({ email: "Cam.Smith@union.ai", hide_email: true, name: "Cam Smith" }, [])).toBe("cam");
  });

  test("a display name that is the address does not stand in for one a person hides", () => {
    expect(pickLinuxUser({ email: "cam.smith@union.ai", hide_email: true, name: "cam.smith@union.ai" }, [])).toBe("member");
    expect(teamMachineGitIdentity({ email: "cam.smith@union.ai", hide_email: true, name: "cam.smith@union.ai", github: "camgh" })).toEqual({ name: "camgh", email: "camgh@users.noreply.github.com" });
    // An account made after July 2017 is linked by its id and login.
    expect(teamMachineGitIdentity({ email: "cam.smith@union.ai", hide_email: true, name: "Cam", github: "camgh", github_id: "12345" })).toEqual({ name: "Cam", email: "12345+camgh@users.noreply.github.com" });
    expect(teamMachineGitIdentity({ email: "cam.smith@union.ai", hide_email: true, name: "cam.smith@union.ai" })).toEqual({ name: "Teammate", email: "codecast@local" });
    expect(teamMachineGitIdentity({ email: "cam.smith@union.ai", hide_email: true, name: "Cam Smith" })).toEqual({ name: "Cam Smith", email: "codecast@local" });
    // shown, the name is the person's own
    expect(teamMachineGitIdentity({ email: "cam.smith@union.ai", name: "cam.smith@union.ai" }).name).toBe("cam.smith@union.ai");
  });

  test("a taken or reserved name gets a number; a valid free request wins", () => {
    expect(pickLinuxUser({ github: "ashot" }, ["ashot"])).toBe("ashot2");
    expect(pickLinuxUser({ github: "ubuntu" }, [])).toBe("ubuntu2");
    expect(pickLinuxUser({ requested: "ap", github: "ashot" }, [])).toBe("ap");
    expect(pickLinuxUser({ requested: "Bad Name", github: "ashot" }, [])).toBe("ashot");
  });
});

describe("the team machine marker", () => {
  test("round-trips, and an empty or foreign marker parses to nothing", () => {
    const m = { key: "ab".repeat(24), admin: "ubuntu", team: "jd7abc" };
    expect(parseTeamHostMarker(formatTeamHostMarker(m))).toEqual(m);
    expect(parseTeamHostMarker("")).toEqual({});
    expect(parseTeamHostMarker("key=$(rm -rf /)\nadmin=root user")).toEqual({});
  });
});
