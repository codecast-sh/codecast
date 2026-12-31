import { describe, expect, test } from "bun:test";
import { settingsAfterSnippet, stableModeOf, machineSettingValues, reportedMachineValues, rewindEnabled, isMachineSetting } from "./harnessHooks";

// The server mirrors this onto the device row and the web paints it before the
// daemon reports, so the two can never disagree about one switch.
describe("settingsAfterSnippet", () => {
  test("a snippet lands in the snippets bag, beside the others", () => {
    expect(settingsAfterSnippet({ snippets: { a: true }, hooks_enabled: true }, { snippet: "b", enabled: false })).toEqual({
      snippets: { a: true, b: false },
      hooks_enabled: true,
    });
  });

  test("a machine setting writes its own config key, not the bag", () => {
    expect(settingsAfterSnippet({ snippets: { a: true } }, { snippet: "hooks", enabled: false })).toEqual({
      snippets: { a: true },
      hooks_enabled: false,
    });
    expect(settingsAfterSnippet(undefined, { snippet: "auto_update", enabled: true })).toEqual({ auto_update: true });
  });

  test("stable carries its mode and reach; the mode defaults from on or off", () => {
    expect(settingsAfterSnippet({}, { snippet: "stable", enabled: true, mode: "team", global: true })).toEqual({ stable_mode: "team", stable_global: true });
    expect(settingsAfterSnippet({}, { snippet: "stable", enabled: false })).toEqual({ stable_mode: "off", stable_global: false });
    expect(stableModeOf({ snippet: "stable", enabled: true })).toBe("solo");
  });
});

test("Rewind is opt-in on each machine and the heartbeat agrees with the switch", () => {
  expect(isMachineSetting("rewind")).toBe(true);
  expect(machineSettingValues(undefined)).toEqual({
    hooks_enabled: true,
    auto_update: true,
    session_trailer: true,
    wip_snapshots_enabled: false,
  });
  expect(rewindEnabled({ wip_snapshots_enabled: "true" })).toBe(false);
  const on = settingsAfterSnippet({ hooks_enabled: false }, { snippet: "rewind", enabled: true });
  expect(rewindEnabled(on)).toBe(true);
  expect(machineSettingValues(on)).toMatchObject({ hooks_enabled: false, wip_snapshots_enabled: true });
  const off = settingsAfterSnippet(on, { snippet: "rewind", enabled: false });
  expect(rewindEnabled(off)).toBe(false);
  expect(machineSettingValues(off).wip_snapshots_enabled).toBe(false);
});

test("the heartbeat says the daemon can start a session without memory, and keeps the machine settings", () => {
  expect(reportedMachineValues(undefined)).toEqual({ ...machineSettingValues(undefined), no_memory_launch: true });
  expect(reportedMachineValues({ hooks_enabled: false }).hooks_enabled).toBe(false);
});
