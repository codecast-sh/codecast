import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The new-session sheet is too heavy to mount in a unit test (machines,
// projects, composer, a dozen sheets), so its model wiring is held at the
// source: the rail comes from modelRail, the one function the web picker calls,
// with the viewer's preference and the keys that stay, and the sheet is handed
// that rail with the client it belongs to. Dropping `pref` or `keep` there
// leaves every other test green and the person's arrangement ignored on the
// phone, which is what this fails on. The session header's chip is mounted in
// components/ModelSwitcherChip.test.tsx.
const source = readFileSync(`${import.meta.dir}/../components/session/NewSessionSheet.tsx`, "utf8");
const squash = (text: string) => text.replace(/\s+/g, " ");

function railCall(): string {
  const at = source.indexOf("modelRail({");
  expect(at).toBeGreaterThanOrEqual(0);
  return squash(source.slice(at, source.indexOf("})", at) + 2));
}

describe("the new-session sheet draws the model list the person arranged", () => {
  test("the rail is one modelRail call that carries the preference, the keys that stay and the machine's inventory", () => {
    const call = railCall();
    expect(call).toMatch(/\bpref\b/);
    expect(call).toMatch(/\bkeep\b/);
    expect(call).toMatch(/inventory: inventoryIds/);
    expect(call).toContain("launch: true");
  });

  test("the preference is the viewer's for the picked client, and the session's model and pinned default are kept", () => {
    const flat = squash(source);
    expect(flat).toContain("useModelPreference(agentId)");
    expect(flat).toMatch(/const keep = useMemo\(\(\) => modelKeepKeys\(pref, model, defaultKey\)/);
  });

  test("the inventory is the picked machine's own, through the shared reader", () => {
    expect(squash(source)).toMatch(/modelInventoryIds\(selectedDevice \? \[selectedDevice\] : \[\], agentId\)/);
  });

  test("no rail or fallback logic of its own is left in the sheet", () => {
    expect(source).not.toMatch(/featuredModelsFor|hiddenInventoryModels|launchRailOptions|liveRailOptions/);
  });

  test("the sheet is handed the rail's models and hidden models, for the client they belong to", () => {
    const start = source.indexOf("<ModelEffortSheet");
    expect(start).toBeGreaterThanOrEqual(0);
    const element = squash(source.slice(start, source.indexOf("/>", start)));
    expect(element).toContain("models={rail.models}");
    expect(element).toContain("hidden={rail.hidden}");
    expect(element).toMatch(/agentType=\{/);
  });
});
