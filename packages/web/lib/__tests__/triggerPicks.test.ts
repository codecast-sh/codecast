// The choices the trigger form offers: derived from the registry and the support table, the union of what the viewer's
// own machines report, and never a name from a team pool.
import { expect, test } from "bun:test";
import { pinChoices, pinRosterSig, triggerAgentOptions, agentTakesPin, pinProfileKind, type PinMachine } from "../triggerPicks";
import { pinEdit, pinForAgent } from "../../app/triggers/triggerFormCheck";

const report = (ids: string[], can_launch = true) => ({ hash: "h", collected_at: 1, can_launch, profiles: ids.map((id) => ({ id, models: [] })) });
const machine = (id: string, ids: string[], extra: Partial<PinMachine> = {}): PinMachine => ({ device_id: id, label: id, claude_profiles: report(ids), ...extra });

test("the agents are the table's, and only claude and opencode take a pin", () => {
  expect(triggerAgentOptions().map((o) => o.id)).toContain("claude");
  for (const id of ["claude", "opencode"]) expect(agentTakesPin(id)).toBe(true);
  for (const id of triggerAgentOptions().map((o) => o.id).filter((id) => id !== "claude" && id !== "opencode")) expect(agentTakesPin(id)).toBe(false);
});

test("accounts and profiles are the union of the machines, each with the machines that lack it, and a pool copy is left out", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }, { name: "home" }, { name: "pooled", pool_share_id: "s" }] },
      { device_id: "b", label: "Server", profiles: [{ name: "work" }] },
    ],
    machines: [machine("a", ["go", "kimi"], { display_name: "Studio" }), machine("b", ["go"]), machine("c", [], { claude_profiles: report(["hidden"], false) })],
    held: {},
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["home", ["Server"]], ["work", []]]);
  expect(out.profiles.map((c) => [c.name, c.missingOn])).toEqual([["go", []], ["kimi", ["b"]]]);
});

test("two machines that carry one label are two machines, and each one that lacks a name is named", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }] },
      { device_id: "b", label: "Mac", profiles: [{ name: "other" }] },
    ],
    machines: [],
    held: {},
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["other", ["Mac"]], ["work", ["Mac"]]]);
  const both = pinChoices({ accounts: [{ device_id: "a", label: "Mac", profiles: [{ name: "x" }] }, { device_id: "b", label: "Mac", profiles: [{ name: "y" }] }], machines: [], held: {} });
  expect(both.accounts.map((c) => [c.name, c.missingOn])).toEqual([["x", ["Mac"]], ["y", ["Mac"]]]);
});

test("a pin the trigger holds stays a choice when no machine reports it, and is marked", () => {
  const out = pinChoices({ accounts: [], machines: [], held: { cc_account: "old" } });
  expect(out.accounts).toEqual([{ name: "old", label: "old", missingOn: [], reported: false }]);
  expect(out.profiles).toEqual([]);
});

test("an edit names a pin only when it moved, and takes one off with an empty string", () => {
  expect(pinEdit({ cc_account: "w" }, { cc_account: "w" })).toEqual({});
  expect(pinEdit({ cc_account: "w" }, { claude_profile: "p" })).toEqual({ cc_account: "", claude_profile: "p" });
  expect(pinEdit({ cc_account: "w" }, {})).toEqual({ cc_account: "" });
  expect(pinEdit({}, {})).toEqual({});
});

test("a pooled account the trigger holds is on the machine that carries it, and a machine with no accounts lacks none", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "shared", pool_share_id: "s" }] },
      { device_id: "b", label: "Srv", profiles: [{ name: "work" }] },
      { device_id: "c", label: "Old", profiles: [] },
    ],
    machines: [],
    held: { cc_account: "shared" },
  });
  const shared = out.accounts.find((c) => c.name === "shared")!;
  expect(shared.reported).toBe(true);
  expect(shared.missingOn).toEqual(["Srv"]);
  expect(out.accounts.find((c) => c.name === "work")!.missingOn).toEqual(["Mac"]);
});

test("an OpenCode run is picked a profile and Codex, which has no picker yet, is not", () => {
  expect(agentTakesPin("opencode")).toBe(true);
  expect(agentTakesPin("codex")).toBe(false);
  expect(pinProfileKind("codex")).toBeUndefined(); // a trigger can hold a Codex profile, but the form has no picker for it yet
  expect(pinProfileKind("opencode")).toBe("opencode");
  expect(agentTakesPin("not-an-agent")).toBe(false);
});

const ocReport = (ids: string[], can_launch = true) => ({ hash: "o", collected_at: 1, can_launch, profiles: ids.map((id) => ({ id, models: [] })) });

test("OpenCode profiles are the union of the machines that can start one, each with the machines that lack it, and carry their looks", () => {
  const out = pinChoices({
    accounts: [],
    machines: [
      machine("a", [], { display_name: "Studio", opencode_profiles: ocReport(["go", "zen"]), agent_profile_looks: { opencode: { zen: { name: "Zen coding" } } } }),
      machine("b", [], { opencode_profiles: ocReport(["go"]) }),
      machine("c", [], { opencode_profiles: ocReport(["hidden"], false) }),
      machine("d", []),
    ],
    held: {},
  });
  expect(out.opencodeProfiles.map((c) => [c.name, c.label, c.missingOn])).toEqual([["go", "go", []], ["zen", "Zen coding", ["b"]]]);
  expect(out.profiles).toEqual([]);
});

test("an OpenCode profile the trigger holds stays a choice when no machine reports it, and is marked", () => {
  const out = pinChoices({ accounts: [], machines: [machine("a", [], { opencode_profiles: ocReport(["go"]) })], held: { opencode_profile: "old" } });
  expect(out.opencodeProfiles.map((c) => [c.name, c.reported])).toEqual([["go", true], ["old", false]]);
});

test("a roster whose OpenCode profiles changed wakes the form, and a beat does not", () => {
  const before = pinRosterSig([machine("a", [], { opencode_profiles: ocReport(["go"]) })]);
  expect(pinRosterSig([machine("a", [], { opencode_profiles: { ...ocReport(["go", "zen"]), hash: "o2" } })])).not.toBe(before);
  expect(pinRosterSig([machine("a", [], { opencode_profiles: ocReport(["go"], false) })])).not.toBe(before);
  expect(pinRosterSig([machine("a", [], { opencode_profiles: ocReport(["go"]), agent_profile_looks: { opencode: { go: { name: "Go" } } } })])).not.toBe(before);
  expect(pinRosterSig([{ ...machine("a", [], { opencode_profiles: ocReport(["go"]) }), last_seen: 9 } as PinMachine])).toBe(before);
});

test("a pin is cut to what the agent takes: an account and a Claude profile for claude, an OpenCode profile for opencode, none for the rest", () => {
  const all = { cc_account: "work", claude_profile: "kimi", codex_profile: "c", opencode_profile: "go" };
  expect(pinForAgent("claude", all)).toEqual({ cc_account: "work", claude_profile: "kimi" });
  expect(pinForAgent("opencode", all)).toEqual({ opencode_profile: "go" });
  for (const agent of ["gemini", "pi", "grok", "not-an-agent"]) expect(pinForAgent(agent, all)).toEqual({});
  expect(pinForAgent("codex", all)).toEqual({ codex_profile: "c" });
});
