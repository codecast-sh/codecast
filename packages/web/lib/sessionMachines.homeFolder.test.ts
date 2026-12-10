import { describe, expect, test } from "bun:test";
import { machineLacksProject } from "./sessionMachines";

// ct-108154: a session's project can be a folder ABOVE the project roots a
// machine reports, such as the home folder. Every project root sits inside it,
// so the machine plainly has it; the picker must not mark it "no kferrero".
describe("a project folder above the machine's reported project roots", () => {
  const mini = {
    device_id: "mini", label: "Keiths-Mac-mini-3", platform: "darwin", online: true, is_remote: false, last_seen: 1,
    local_project_roots: ["/Users/kferrero/src/app", "/Users/kferrero/code/site"],
  };
  const home = { path: "/Users/kferrero" };

  test("the home folder holding the machine's projects is not marked missing", () => {
    expect(machineLacksProject(mini, home)).toBe(false);
  });

  test("a trailing slash on the home folder reads the same", () => {
    expect(machineLacksProject(mini, { path: "/Users/kferrero/" })).toBe(false);
  });

  test("a sibling folder that merely shares a prefix still counts as missing", () => {
    expect(machineLacksProject(mini, { path: "/Users/kferr" })).toBe(true);
  });
});
