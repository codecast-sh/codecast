// The choices the trigger form offers: derived from the registry and the support table, the union of what the viewer's
// own machines report, and never a name from a team pool.
import { expect, test } from "bun:test";
import { pinChoices, pinOfferCount, pinRosterSig, runnableMachines, triggerAgentOptions, agentTakesPin, pinProfileKind, type PinMachine } from "../triggerPicks";
import { pinEdit, pinForAgent } from "../../app/triggers/triggerFormCheck";

const report = (ids: string[], can_launch = true) => ({ hash: "h", collected_at: 1, can_launch, profiles: ids.map((id) => ({ id, models: [] })) });
/** Every machine these tests name can run the trigger. */
const ALL = new Set(["a", "b", "c", "d"]);
const machine = (id: string, ids: string[], extra: Partial<PinMachine> = {}): PinMachine => ({ device_id: id, label: id, claude_profiles: report(ids), ...extra });

test("the agents are the table's, and only claude, codex and opencode take a pin", () => {
  expect(triggerAgentOptions().map((o) => o.id)).toContain("claude");
  const pinned = ["claude", "codex", "opencode"];
  for (const id of pinned) expect(agentTakesPin(id)).toBe(true);
  for (const id of triggerAgentOptions().map((o) => o.id).filter((id) => !pinned.includes(id))) expect(agentTakesPin(id)).toBe(false);
});

test("accounts and profiles are the union of the machines, each with the machines that lack it, and a pool copy is left out", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }, { name: "home" }, { name: "pooled", pool_share_id: "s" }] },
      { device_id: "b", label: "Server", profiles: [{ name: "work" }] },
    ],
    machines: [machine("a", ["go", "kimi"], { display_name: "Studio" }), machine("b", ["go"]), machine("c", [], { claude_profiles: report(["hidden"], false) })],
    held: {},
    runnable: ALL,
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["home", ["Server"]], ["work", []]]);
  expect(out.profiles.claude.map((c) => [c.name, c.missingOn])).toEqual([["go", []], ["kimi", ["b"]]]);
});

test("two machines that carry one label are two machines, and each one that lacks a name is named", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }] },
      { device_id: "b", label: "Mac", profiles: [{ name: "other" }] },
    ],
    machines: [],
    held: {},
    runnable: ALL,
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["other", ["Mac"]], ["work", ["Mac"]]]);
  const both = pinChoices({ accounts: [{ device_id: "a", label: "Mac", profiles: [{ name: "x" }] }, { device_id: "b", label: "Mac", profiles: [{ name: "y" }] }], machines: [], held: {}, runnable: ALL });
  expect(both.accounts.map((c) => [c.name, c.missingOn])).toEqual([["x", ["Mac"]], ["y", ["Mac"]]]);
});

test("a pin the trigger holds stays a choice when no machine reports it, and is marked", () => {
  const out = pinChoices({ accounts: [], machines: [], held: { cc_account: "old" } });
  expect(out.accounts).toEqual([{ name: "old", label: "old", missingOn: [], reported: false }]);
  expect(out.profiles.claude).toEqual([]);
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
    runnable: ALL,
  });
  const shared = out.accounts.find((c) => c.name === "shared")!;
  expect(shared.reported).toBe(true);
  expect(shared.missingOn).toEqual(["Srv"]);
  expect(out.accounts.find((c) => c.name === "work")!.missingOn).toEqual(["Mac"]);
});

test("each agent with profiles is picked its own kind", () => {
  for (const kind of ["claude", "codex", "opencode"] as const) expect(pinProfileKind(kind)).toBe(kind);
  expect(pinProfileKind("gemini")).toBeUndefined();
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
    runnable: ALL,
  });
  expect(out.profiles.opencode.map((c) => [c.name, c.label, c.missingOn])).toEqual([["go", "go", []], ["zen", "Zen coding", ["b"]]]);
  expect(out.profiles.claude).toEqual([]);
});

test("an OpenCode profile the trigger holds stays a choice when no machine reports it, and is marked", () => {
  const out = pinChoices({ accounts: [], machines: [machine("a", [], { opencode_profiles: ocReport(["go"]) })], held: { opencode_profile: "old" } });
  expect(out.profiles.opencode.map((c) => [c.name, c.reported])).toEqual([["go", true], ["old", false]]);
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

test("Codex profiles are read as OpenCode's are, from the machines that can start one, and never mix with them", () => {
  const machines = [
    machine("a", [], { codex_profiles: ocReport(["work", "side"]), opencode_profiles: ocReport(["go"]), agent_profile_looks: { codex: { side: { name: "Side job" } } } }),
    machine("b", [], { codex_profiles: ocReport(["work"]) }),
    machine("c", [], { codex_profiles: ocReport(["hidden"], false) }),
  ];
  const out = pinChoices({ accounts: [], machines, held: { codex_profile: "old" }, runnable: ALL });
  expect(out.profiles.codex.map((c) => [c.name, c.label, c.missingOn, c.reported])).toEqual([["side", "Side job", ["b"], true], ["work", "work", [], true], ["old", "old", [], false]]);
  expect(out.profiles.opencode.map((c) => c.name)).toEqual(["go"]);
  const before = pinRosterSig(machines);
  expect(pinRosterSig([{ ...machines[0]!, codex_profiles: { ...ocReport(["work"]), hash: "c2" } }, ...machines.slice(1)])).not.toBe(before);
  expect(pinRosterSig([{ ...machines[0]!, agent_profile_looks: { codex: { side: { name: "Renamed" } } } }, ...machines.slice(1)])).not.toBe(before);
});

test("a machine is named as lacking a choice only when the trigger can run there: unknown, or another machine, names none", () => {
  const input = {
    accounts: [{ device_id: "a", label: "Mac", profiles: [{ name: "work" }, { name: "home" }] }, { device_id: "b", label: "Server", profiles: [{ name: "work" }] }],
    machines: [machine("a", ["go"]), machine("b", ["other"])],
    held: { cc_account: "shared" },
  };
  const named = (runnable?: Set<string> | null) => pinChoices({ ...input, runnable }).accounts.map((c) => [c.name, c.missingOn]);
  expect(named(new Set(["a", "b"]))).toEqual([["home", ["Server"]], ["work", []], ["shared", []]]);
  expect(named(new Set(["a"]))).toEqual([["home", []], ["work", []], ["shared", []]]);
  expect(named(null)).toEqual([["home", []], ["work", []], ["shared", []]]);
  expect(named()).toEqual([["home", []], ["work", []], ["shared", []]]);
  expect(pinChoices({ ...input, runnable: new Set(["a", "b"]) }).profiles.claude.map((c) => [c.name, c.missingOn])).toEqual([["go", ["b"]], ["other", ["a"]]]);
  expect(pinChoices({ ...input, runnable: new Set(["a"]) }).profiles.claude.map((c) => [c.name, c.missingOn])).toEqual([["go", []], ["other", ["a"]]]);
  // a held profile no machine reports is not "lacking" anywhere: it is the held one's own mark
  expect(pinChoices({ ...input, held: { claude_profile: "old" }, runnable: ALL }).profiles.claude.find((c) => c.name === "old")).toEqual({ name: "old", label: "old", missingOn: [], reported: false });
});

const roster = (roots: Record<string, string[]>, remote: string[] = []) => Object.entries(roots).map(([device_id, local_project_roots]) => ({ device_id, local_project_roots, is_remote: remote.includes(device_id) }));

test("the machines that can take a run: the one it is bound to, else those with its folder, else the ones that are not remote", () => {
  const machines = roster({ mac: ["/Users/sam/code"], srv: ["/home/sam/code", "/srv/shared"], lap: ["/Users/sam/code"] }, ["srv"]);
  expect(runnableMachines({ bound: "srv", path: "/Users/sam/code/app" }, machines)).toEqual(new Set(["srv"]));
  expect(runnableMachines({ path: "/Users/sam/code/app" }, machines)).toEqual(new Set(["mac", "lap"]));
  expect(runnableMachines({ path: "/Users/sam/code" }, machines)).toEqual(new Set(["mac", "lap"]));
  expect(runnableMachines({ path: "/srv/shared/x/" }, machines)).toEqual(new Set(["srv"]));
  expect(runnableMachines({ path: "/Users/sam/codeother" }, machines)).toBeNull();
  expect(runnableMachines({ path: "  " }, machines)).toEqual(new Set(["mac", "lap"]));
  expect(runnableMachines({}, machines)).toEqual(new Set(["mac", "lap"]));
});

test("what cannot be told is unknown: no machine has reported its folders, or the trigger belongs to a project whose folder is the server's", () => {
  expect(runnableMachines({ path: "/x" }, roster({ a: [], b: [] }))).toBeNull();
  expect(runnableMachines({ path: "/x" }, [])).toBeNull();
  expect(runnableMachines({ project: true }, roster({ a: ["/x"] }))).toBeNull();
  expect(runnableMachines({ project: true, path: "/x" }, roster({ a: ["/x"] }))).toEqual(new Set(["a"]));
  expect(runnableMachines({}, [])).toEqual(new Set());
});

test("an agent offers a choice from two ways to pay: its profiles, and for claude the saved accounts, the machine's login counting as one account when none is saved", () => {
  const one = { name: "x", label: "x", missingOn: [], reported: true };
  const choices = (accounts: number, claude: number, codex = 0, opencode = 0) => ({ accounts: Array(accounts).fill(one), profiles: { claude: Array(claude).fill(one), codex: Array(codex).fill(one), opencode: Array(opencode).fill(one) } });
  expect(pinOfferCount(choices(0, 0), "claude")).toBe(1);
  expect(pinOfferCount(choices(1, 0), "claude")).toBe(1);
  expect(pinOfferCount(choices(2, 0), "claude")).toBe(2);
  expect(pinOfferCount(choices(0, 1), "claude")).toBe(2);
  expect(pinOfferCount(choices(1, 1), "claude")).toBe(2);
  expect(pinOfferCount(choices(3, 0, 0, 0), "codex")).toBe(1);
  expect(pinOfferCount(choices(0, 0, 1), "codex")).toBe(2);
  expect(pinOfferCount(choices(5, 5, 0, 1), "opencode")).toBe(2);
  expect(pinOfferCount(choices(5, 5, 1, 0), "opencode")).toBe(1);
});

test("an account a pool copied onto a machine is named as lacking only on the machines that can run the trigger", () => {
  const input = {
    accounts: [{ device_id: "a", label: "Mac", profiles: [{ name: "shared", pool_share_id: "s" }] }, { device_id: "b", label: "Srv", profiles: [{ name: "work" }] }],
    machines: [],
    held: { cc_account: "shared" },
  };
  expect(pinChoices({ ...input, runnable: new Set(["a", "b"]) }).accounts.find((c) => c.name === "shared")!.missingOn).toEqual(["Srv"]);
  expect(pinChoices({ ...input, runnable: new Set(["a"]) }).accounts.find((c) => c.name === "shared")!.missingOn).toEqual([]);
});

test("the form wakes for a machine's folders or remoteness, and a beat or a long list of folders does not lengthen the signature", () => {
  const before = pinRosterSig([{ ...machine("a", []), is_remote: false, local_project_roots: ["/x"] }]);
  expect(pinRosterSig([{ ...machine("a", []), is_remote: true, local_project_roots: ["/x"] }])).not.toBe(before);
  expect(pinRosterSig([{ ...machine("a", []), is_remote: false, local_project_roots: ["/y"] }])).not.toBe(before);
  const many = pinRosterSig([{ ...machine("a", []), local_project_roots: Array.from({ length: 200 }, (_, i) => `/very/long/folder/name/number/${i}`) }]);
  expect(many.length).toBeLessThan(before.length + 40);
});

test("a machine that says it has no account or no profile lacks the choice: it would take the run and refuse it", () => {
  const out = pinChoices({
    accounts: [
      { device_id: "a", label: "Mac", profiles: [{ name: "work" }] },
      { device_id: "b", label: "Server", profiles: [], active_email: "s@x.com" },
      { device_id: "c", label: "Silent", profiles: [] },
    ],
    machines: [machine("a", ["kimi"], { codex_profiles: ocReport(["side"]), opencode_profiles: ocReport(["go"]) }), machine("b", [], { codex_profiles: ocReport([]), opencode_profiles: ocReport([]) }), { device_id: "c", label: "c" }],
    held: {},
    runnable: ALL,
  });
  expect(out.accounts.map((c) => [c.name, c.missingOn])).toEqual([["work", ["Server"]]]);
  for (const kind of ["claude", "codex", "opencode"] as const) expect(out.profiles[kind].map((c) => c.missingOn)).toEqual([["b"]]); // c reports nothing: unknown
});

test("one saved account beside a login that is another account is a choice, and the same account on both machines is none", () => {
  const count = (...accounts: Parameters<typeof pinChoices>[0]["accounts"][number][]) => pinOfferCount(pinChoices({ accounts, machines: [], held: {} }), "claude");
  const mac = { device_id: "a", label: "Mac", active_email: "w@x.com", profiles: [{ name: "work", email: "w@x.com" }] };
  const srv = { device_id: "b", label: "Server", profiles: [] };
  expect(count(mac)).toBe(1);
  expect(count(mac, { ...srv, active_email: "W@x.com" })).toBe(1);
  expect(count(mac, { ...srv, active_email: "other@x.com" })).toBe(2);
  expect(count({ ...mac, active_email: "other@x.com" })).toBe(2);
  expect(count({ ...mac, fleet_email: "team label", profiles: [...mac.profiles, { name: "shared", email: "team label", pool_share_id: "s" }] })).toBe(2); // its sessions run on a team's account
  expect(count(mac, srv)).toBe(1); // no login told
  expect(count({ ...mac, profiles: [{ name: "work" }], active_email: "other@x.com" })).toBe(1); // whose account it is was not told
  expect(count({ ...srv, active_email: "other@x.com", profiles: [{ name: "shared", pool_share_id: "s" }] })).toBe(1); // nothing of one's own to pick
});

test("a machine that reports a project below the folder has the folder too", () => {
  const machines = roster({ mac: ["/Users/sam"], lap: ["/Users/sam/code/app"], srv: ["/home/sam/code"] });
  expect(runnableMachines({ path: "/Users/sam" }, machines)).toEqual(new Set(["mac", "lap"]));
  expect(runnableMachines({ path: "/Users/sam/cod" }, machines)).toEqual(new Set(["mac"]));
});
