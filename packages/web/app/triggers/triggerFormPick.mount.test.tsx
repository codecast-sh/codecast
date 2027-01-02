// The trigger form picks the agent, and for claude who pays: the machine's login, one of the viewer's own Claude accounts
// or one of their provider profiles. The names come from the viewer's own machines in the store and from nowhere else.
import { afterEach, expect, test } from "bun:test";
import { getUndoHistory, undoEntry, _resetUndoStacks } from "@platform/engine";
import { AGENT_LAUNCH_OPTIONS } from "@codecast/shared/contracts";
import { TRIGGER_CLIENT_SUPPORT } from "@codecast/shared/contracts/triggerAgent";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { TriggerForm } = await import("./page");

const convex = offlineConvexClient();
const realMutation = convex.mutation.bind(convex);
const OWNER = "users_samvit";
const base = { _id: "tr1", short_id: "tr-1", user_id: OWNER, title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", mode: "apply", project_path: "/repo" };

const profileReport = (ids: string[]) => ({ hash: ids.join(","), collected_at: 1, can_launch: true, profiles: ids.map((id) => ({ id, models: [] })) });
// Two machines of the viewer's: the mac has the accounts work and home and the profiles claude-go and kimi, the server only work and the profile claude-go.
const MACHINES = [
  { device_id: "mac", label: "Mac", display_name: "Studio", is_remote: false, online: true, platform: "darwin", last_seen: 1, local_project_roots: ["/repo"], claude_profiles: profileReport(["claude-go", "kimi"]), claude_profile_looks: { kimi: { name: "Kimi coding" } } },
  { device_id: "srv", label: "Server", is_remote: true, online: true, platform: "linux", last_seen: 1, local_project_roots: ["/repo"], claude_profiles: profileReport(["claude-go"]) },
];
const ACCOUNTS = { devices: [
  { device_id: "mac", label: "Studio", profiles: [{ name: "work", email: "w@x.com" }, { name: "home", email: "h@x.com" }, { name: "from-the-team-pool", pool_share_id: "share1" }] },
  { device_id: "srv", label: "Server", profiles: [{ name: "work", email: "w@x.com" }] },
] };

const mounted: Array<() => Promise<void>> = [];
afterEach(async () => { while (mounted.length) await mounted.pop()!(); (convex as any).mutation = realMutation; _resetUndoStacks(); });

async function mount(props: { editTask?: any; seedTask?: any; hosted?: boolean }, opts: { viewer?: string; machines?: unknown[]; accounts?: unknown } = {}) {
  const viewer = opts.viewer ?? OWNER;
  await act(async () => useInboxStore.setState({
    currentUser: { _id: viewer },
    agentTasks: props.editTask ? { [props.editTask._id]: props.editTask } : {},
    foreignTriggers: {},
    machineRoster: opts.machines ?? MACHINES,
    settingsData: { [`${viewer}:user:accountProfiles`]: { _id: `${viewer}:user:accountProfiles`, value: opts.accounts ?? ACCOUNTS } },
  } as any));
  const closed: number[] = [];
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => closed.push(1)} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
  mounted.push(async () => { await act(async () => root.unmount()); host.remove(); });
  const select = (label: string) => host.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement | null;
  const choose = (label: string, value: string) => act(async () => {
    const el = select(label)!;
    el.value = value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLButtonElement | undefined;
  const optionTexts = (label: string) => [...select(label)!.querySelectorAll("option")].map((o) => o.textContent ?? "");
  return {
    host, closed, select, optionTexts, button,
    runsOn: () => select("Runs on")?.value ?? null,
    agent: () => select("Agent")?.value ?? null,
    pickAgent: (id: string) => choose("Agent", id),
    pickRunsOn: (value: string) => choose("Runs on", value),
    click: (el: HTMLElement | undefined) => act(async () => el!.click()),
    typeProject: (value: string) => act(async () => {
      const el = host.querySelector('input[placeholder^="Optional path"]') as HTMLInputElement;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }),
    lacking: () => [...host.querySelectorAll("span[title]")].find((e) => e.getAttribute("title") === "The run is refused there")?.textContent ?? null,
    typePrompt: (value: string) => act(async () => {
      const el = host.querySelector("textarea")!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }),
    row: () => (useInboxStore.getState() as any).agentTasks.tr1,
  };
}

/** Sets a new trigger and returns what the create was sent with. */
async function setTrigger(f: Awaited<ReturnType<typeof mount>>) {
  const sent: any[] = [];
  (convex as any).mutation = async (_ref: unknown, args: any) => { sent.push(args); return { id: "new", short_id: "tr-9" }; };
  await f.typePrompt("Check the build");
  await f.click(f.button("Set trigger"));
  const confirm = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Set trigger") && !f.host.contains(b));
  const sheet = document.body.querySelector('[data-switch-row="Runs on"]')?.textContent ?? null;
  const agentRow = document.body.querySelector('[data-switch-row="Agent"]')?.textContent ?? null;
  await act(async () => (confirm as HTMLButtonElement).click());
  return { args: sent[0], sheet, agentRow };
}

test("the form offers every agent a trigger can run, in the new-session picker's order and names, and only those", async () => {
  const f = await mount({});
  const options = [...f.select("Agent")!.querySelectorAll("option")].map((o) => [o.value, o.textContent]);
  const expected = AGENT_LAUNCH_OPTIONS.filter((o) => o.id in TRIGGER_CLIENT_SUPPORT).map((o) => [o.id, o.label]);
  expect(options).toEqual(expected);
  expect(options.length).toBe(Object.keys(TRIGGER_CLIENT_SUPPORT).length);
  expect(f.agent()).toBe("claude");
});

test("a trigger moved to another agent can be moved back, the agent it had included", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "opencode" } });
  expect(f.agent()).toBe("opencode");
  await f.pickAgent("claude");
  await f.click(f.button("Save changes"));
  expect(f.row().agent_type).toBe("claude");
  const again = await mount({ editTask: { ...base, agent_type: "claude" } });
  await again.pickAgent("opencode");
  expect(again.agent()).toBe("opencode");
});

test("the picker lists the viewer's own accounts and profiles once, says which machine lacks one, and leaves out a pool copy", async () => {
  const f = await mount({});
  await f.typeProject("/repo");
  expect(f.optionTexts("Runs on")).toEqual([
    "The machine's login",
    "home (not on Server)", "work",
    "claude-go", "Kimi coding (not on Server)",
  ]);
  expect(f.host.textContent).not.toContain("from-the-team-pool");
});

test("no name of anyone else reaches the picker: a pool copy of a teammate's account and a teammate's trigger", async () => {
  const f = await mount({ seedTask: { ...base, user_id: "users_other", cc_account: undefined, pinned: true } }, {
    machines: [{ ...MACHINES[0], claude_profiles: profileReport(["claude-go"]) }],
    accounts: { devices: [{ device_id: "mac", label: "Studio", profiles: [{ name: "work" }, { name: "teammate-copy", pool_share_id: "s" }] }] },
  });
  expect(f.optionTexts("Runs on")).toContain("work");
  expect(f.host.textContent).not.toContain("teammate-copy");
  expect(f.runsOn()).toBe("");
});

test("an account, then a profile: one control, so the second pick drops the first, and a create sends only the pick", async () => {
  const f = await mount({});
  await f.typeProject("/repo");
  await f.pickRunsOn("account:home");
  expect(f.lacking()).toBe("not on Server");
  await f.pickRunsOn("profile:kimi");
  expect(f.runsOn()).toBe("profile:kimi");
  const { args, sheet, agentRow } = await setTrigger(f);
  expect(args).toMatchObject({ agent_type: "claude", claude_profile: "kimi" });
  expect(args.cc_account).toBeUndefined();
  expect(args.copy_of).toBeUndefined();
  expect(sheet).toContain("profile kimi");
  expect(agentRow).toContain("claude");
});

test("the confirm sheet names the agent and who pays for a create that carries no pin", async () => {
  const plain = await setTrigger(await mount({}));
  expect(plain.agentRow).toContain("claude");
  expect(plain.sheet).toContain("The machine's login");
  expect(plain.args.cc_account).toBeUndefined();
});

test("the confirm sheet of another agent names it and the machine's login, and sends no pin", async () => {
  const f = await mount({});
  await f.pickAgent("gemini");
  expect(f.runsOn()).toBeNull();
  const sent = await setTrigger(f);
  expect(sent.agentRow).toContain("gemini");
  expect(sent.sheet).toContain("The machine's login");
  expect(sent.args).toMatchObject({ agent_type: "gemini" });
  expect(sent.args.cc_account).toBeUndefined();
});

test("an edit from an account to a profile is one save and one undo that restores both, and an agent with no pin takes it off", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "work" } });
  expect(f.runsOn()).toBe("account:work");
  await f.pickRunsOn("profile:claude-go");
  await f.click(f.button("Save changes"));
  expect(f.closed).toEqual([1]);
  expect(f.row()).toMatchObject({ claude_profile: "claude-go" });
  expect(f.row().cc_account).toBeUndefined();
  expect(undoEntry(getUndoHistory().items[0]!.id)).toBe(true);
  expect(f.row()).toMatchObject({ cc_account: "work" });
  expect(f.row().claude_profile).toBeUndefined();
});

test("a pin no machine reports now stays shown and selected, marked, and an unrelated save leaves it alone", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "retired" } }, { machines: [], accounts: { devices: [] } });
  expect(f.runsOn()).toBe("account:retired");
  expect(f.optionTexts("Runs on")).toContain("retired (no machine has it now)");
  await f.typePrompt("Sweep again");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ prompt: "Sweep again", cc_account: "retired" });
  const picked = await mount({ editTask: { ...base, cc_account: "retired" } }, { machines: [], accounts: { devices: [] } });
  await picked.pickRunsOn("");
  await picked.click(picked.button("Save changes"));
  expect(picked.row().cc_account).toBeUndefined();
});

test("a teammate's trigger shows no picker and no name, only that it is pinned", async () => {
  const f = await mount({ editTask: { ...base, cc_account: undefined, pinned: true } }, { viewer: "users_mate" });
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).toContain("Pinned by its owner");
  expect(f.host.textContent).not.toMatch(/work|home|claude-go/);
  expect(f.select("Agent")!.disabled).toBe(true);
});

test("a pinned trigger opened before the viewer is known says it is pinned, never that it runs on the machine's login", async () => {
  const f = await mount({ editTask: { ...base, cc_account: undefined, pinned: true } }, { viewer: "" });
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).toContain("Pinned by its owner");
});

test("a session-bound trigger that still holds a pin says so when the picked agent takes it off", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "work", originating_conversation_id: "c1" } });
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).not.toContain("comes off");
  await f.pickAgent("gemini");
  expect(f.host.textContent).toContain("account work comes off");
});

test("a hosted routine has no agent and no pin to pick", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "codecast", hosted_home: true } });
  expect(f.select("Agent")).toBeNull();
  expect(f.select("Runs on")).toBeNull();
});

test("a long account name and a long profile name stay inside the row", async () => {
  const account = "a".repeat(40);
  const profile = "p".repeat(64);
  const f = await mount({ editTask: { ...base, cc_account: account } }, {
    machines: [{ ...MACHINES[0], claude_profiles: profileReport([profile]) }],
    accounts: { devices: [{ device_id: "mac", label: "Studio", profiles: [{ name: account }] }] },
  });
  const el = f.select("Runs on")!;
  expect(el.title).toBe(account);
  expect(el.className).toContain("truncate");
  expect(el.parentElement!.className).toContain("max-w-full");
  expect(el.parentElement!.className).toContain("min-w-0");
  expect(f.optionTexts("Runs on")).toContain(profile);
});

test("a copy that takes another account sends that one and names the original without a pin", async () => {
  const picked = await mount({ seedTask: { ...base, cc_account: "work" } });
  expect(picked.runsOn()).toBe("account:work");
  await picked.pickRunsOn("account:home");
  const other = await setTrigger(picked);
  expect(other.sheet).toContain("account home");
  expect(other.args).toMatchObject({ cc_account: "home", copy_of: { task_id: "tr1" } });
  expect(other.args.copy_of.cc_account).toBeUndefined();
});

test("a copy put back on its original's account keeps it as the original's, so the server checks it still has it", async () => {
  const back = await mount({ seedTask: { ...base, cc_account: "work" } });
  await back.pickRunsOn("account:home");
  await back.pickRunsOn("account:work");
  const same = await setTrigger(back);
  expect(same.args.copy_of).toEqual({ task_id: "tr1", cc_account: "work" });
  expect(same.args.cc_account).toBeUndefined();
});

test("an edit moved to an agent that takes no account says which pin comes off, and moving back keeps it", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "work" } });
  await f.pickAgent("gemini");
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).toContain("account work comes off");
  await f.pickAgent("claude");
  expect(f.runsOn()).toBe("account:work");
  await f.pickAgent("gemini");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ agent_type: "gemini" });
  expect(f.row().cc_account).toBeUndefined();
});

test("a trigger that runs in a session offers no account, since it uses that session's, and a copy of it does", async () => {
  for (const home of [{ originating_conversation_id: "c1" }, { role_id: "r1" }, { project_id: "p1" }]) {
    const f = await mount({ editTask: { ...base, ...home } });
    expect(f.select("Runs on")).toBeNull();
    expect(f.host.textContent).not.toContain("Runs on");
  }
  expect((await mount({ editTask: { ...base, project_id: "p1", project_spawn: true } })).runsOn()).toBe("");
  expect((await mount({ seedTask: { ...base, originating_conversation_id: "c1" } })).runsOn()).toBe("");
});

test("the confirm sheet of a hosted routine names no login", async () => {
  const f = await mount({ seedTask: { ...base, agent_type: "codecast", hosted_home: true } });
  const { sheet, args } = await setTrigger(f);
  expect(sheet).toBeNull();
  expect(args.cc_account).toBeUndefined();
});

// An OpenCode trigger is picked a profile the way a Claude one is, from the profiles the viewer's machines report for it
// (the roster the new-session picker reads), with the same words for a machine that lacks one.
const ocReport = (ids: string[], can_launch = true) => ({ hash: ids.join(","), collected_at: 1, can_launch, profiles: ids.map((id) => ({ id, models: [] })) });
const OC_MACHINES = [
  { ...MACHINES[0], opencode_profiles: ocReport(["go", "zen"]), agent_profile_looks: { opencode: { zen: { name: "Zen coding" } } } },
  { ...MACHINES[1], opencode_profiles: ocReport(["go"]) },
  { device_id: "old", label: "Laptop", is_remote: false, online: false, platform: "linux", last_seen: 1, local_project_roots: [], opencode_profiles: ocReport(["only-here"], false) },
];

test("an OpenCode trigger lists the machine's login and the OpenCode profiles of the viewer's machines, with the machines that lack one, and no Claude choice", async () => {
  const f = await mount({}, { machines: OC_MACHINES });
  await f.pickAgent("opencode");
  await f.typeProject("/repo");
  expect(f.optionTexts("Runs on")).toEqual(["The machine's login", "go", "Zen coding (not on Server)"]);
  expect(f.host.textContent).not.toMatch(/work|home|claude-go|Kimi|only-here/);
  expect(f.runsOn()).toBe("");
});

test("an OpenCode profile picked is what a create sends and the review shows, and nothing of Claude's", async () => {
  const f = await mount({}, { machines: OC_MACHINES });
  await f.pickRunsOn("account:home");
  await f.pickAgent("opencode");
  expect(f.runsOn()).toBe("");
  await f.typeProject("/repo");
  await f.pickRunsOn("opencode:zen");
  expect(f.lacking()).toBe("not on Server");
  const { args, sheet, agentRow } = await setTrigger(f);
  expect(args).toMatchObject({ agent_type: "opencode", opencode_profile: "zen" });
  for (const key of ["cc_account", "claude_profile", "codex_profile"]) expect(args[key]).toBeUndefined();
  expect(sheet).toContain("profile zen");
  expect(agentRow).toContain("opencode");
});

test("a profile or account picked for claude does not travel to another agent, and comes back with claude", async () => {
  const f = await mount({}, { machines: OC_MACHINES });
  await f.pickRunsOn("profile:kimi");
  await f.pickAgent("opencode");
  await f.pickAgent("gemini");
  expect(f.select("Runs on")).toBeNull();
  const sent = await setTrigger(f);
  for (const key of ["cc_account", "claude_profile", "opencode_profile", "codex_profile"]) expect(sent.args[key]).toBeUndefined();
  const g = await mount({}, { machines: OC_MACHINES });
  await g.pickRunsOn("profile:kimi");
  await g.pickAgent("opencode");
  await g.pickAgent("claude");
  expect(g.runsOn()).toBe("profile:kimi");
});

test("a pick made for one agent never lands on another: back on claude the trigger has its own pin, and a create sends no OpenCode profile", async () => {
  const f = await mount({ editTask: { ...base, claude_profile: "kimi" } }, { machines: OC_MACHINES });
  await f.pickAgent("opencode");
  await f.pickRunsOn("opencode:zen");
  await f.pickAgent("claude");
  expect(f.runsOn()).toBe("profile:kimi");
  expect(f.host.textContent).not.toContain("comes off");
  await f.pickAgent("opencode");
  expect(f.runsOn()).toBe("opencode:zen");
  await f.pickRunsOn("");
  await f.pickAgent("claude");
  expect(f.runsOn()).toBe("profile:kimi");
  const g = await mount({}, { machines: OC_MACHINES });
  await g.pickAgent("opencode");
  await g.pickRunsOn("opencode:zen");
  await g.pickAgent("claude");
  expect(g.runsOn()).toBe("");
  const { args } = await setTrigger(g);
  for (const key of ["cc_account", "claude_profile", "opencode_profile", "codex_profile"]) expect(args[key]).toBeUndefined();
});

test("an edit from a claude profile to an OpenCode one is one save that takes the old off and sets the new, and one undo that restores both", async () => {
  const f = await mount({ editTask: { ...base, claude_profile: "kimi" } }, { machines: OC_MACHINES });
  await f.pickAgent("opencode");
  expect(f.runsOn()).toBe("");
  expect(f.host.textContent).toContain("profile kimi comes off");
  await f.pickRunsOn("opencode:go");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ agent_type: "opencode", opencode_profile: "go" });
  expect(f.row().claude_profile).toBeUndefined();
  expect(undoEntry(getUndoHistory().items[0]!.id)).toBe(true);
  expect(f.row()).toMatchObject({ agent_type: "claude", claude_profile: "kimi" });
  expect(f.row().opencode_profile).toBeUndefined();
});

test("moving a pinned claude trigger to opencode and saving with no pick leaves it on the machine's login", async () => {
  const f = await mount({ editTask: { ...base, cc_account: "work" } }, { machines: OC_MACHINES });
  await f.pickAgent("opencode");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ agent_type: "opencode" });
  expect(f.row().cc_account).toBeUndefined();
  expect(f.row().opencode_profile).toBeUndefined();
});

test("an OpenCode profile that no machine reports now stays shown and selected, and an unrelated save leaves it alone", async () => {
  const held = { ...base, agent_type: "opencode", opencode_profile: "retired" };
  const f = await mount({ editTask: held }, { machines: OC_MACHINES });
  expect(f.runsOn()).toBe("opencode:retired");
  expect(f.optionTexts("Runs on")).toContain("retired (no machine has it now)");
  await f.typePrompt("Sweep again");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ prompt: "Sweep again", opencode_profile: "retired" });
  const picked = await mount({ editTask: held }, { machines: OC_MACHINES });
  await picked.pickRunsOn("opencode:go");
  await picked.click(picked.button("Save changes"));
  expect(picked.row().opencode_profile).toBe("go");
});

const ocSeed = { ...base, agent_type: "opencode", opencode_profile: "go" };

test("a copy of an OpenCode trigger keeps its profile as the original's, so the server checks it still has it", async () => {
  const seed = ocSeed;
  const kept = await mount({ seedTask: seed }, { machines: OC_MACHINES });
  expect(kept.runsOn()).toBe("opencode:go");
  const same = await setTrigger(kept);
  expect(same.args.copy_of).toEqual({ task_id: "tr1", opencode_profile: "go" });
  expect(same.args.opencode_profile).toBeUndefined();
});

test("a copy of an OpenCode trigger that takes another profile sends that and names the original without it", async () => {
  const seed = ocSeed;
  const other = await mount({ seedTask: seed }, { machines: OC_MACHINES });
  await other.pickRunsOn("opencode:zen");
  const sent = await setTrigger(other);
  expect(sent.args).toMatchObject({ opencode_profile: "zen", copy_of: { task_id: "tr1" } });
  expect(sent.args.copy_of.opencode_profile).toBeUndefined();
});

test("a teammate's OpenCode trigger shows no picker and no profile name, only that it is pinned", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "opencode", opencode_profile: undefined, pinned: true } }, { viewer: "users_mate", machines: OC_MACHINES });
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).toContain("Pinned by its owner");
  expect(f.host.textContent).not.toMatch(/\bgo\b|zen/i);
  const copy = await mount({ seedTask: { ...base, user_id: "users_other", agent_type: "opencode", opencode_profile: undefined, pinned: true } }, { machines: OC_MACHINES });
  expect(copy.runsOn()).toBe("");
  expect(copy.host.textContent).not.toContain("no pin");
});

test("a machine whose daemon cannot start an OpenCode profile offers none, so there is nothing to choose and no row", async () => {
  const f = await mount({}, { machines: [OC_MACHINES[2]] });
  await f.pickAgent("opencode");
  expect(f.select("Runs on")).toBeNull();
});

test("a copy shows the OpenCode profile its original holds now, though no machine reports it", async () => {
  const f = await mount({ seedTask: ocSeed }, { machines: OC_MACHINES });
  await act(async () => useInboxStore.setState({ agentTasks: { tr1: { ...ocSeed, opencode_profile: "swapped" } } } as any));
  expect(f.runsOn()).toBe("opencode:swapped");
  expect(f.optionTexts("Runs on")).toContain("swapped (no machine has it now)");
  useInboxStore.setState({ agentTasks: {} } as any);
});

// A Codex trigger is picked a profile the same way. A run under one never falls back to the machine's own login.
const CODEX_MACHINES = [
  { ...OC_MACHINES[0], codex_profiles: ocReport(["side", "work-codex"]), agent_profile_looks: { codex: { side: { name: "Side job" } } } },
  { ...OC_MACHINES[1], codex_profiles: ocReport(["work-codex"]) },
  { ...OC_MACHINES[2], codex_profiles: ocReport(["cannot-start"], false) },
];

test("a Codex trigger lists the machine's login and the Codex profiles of the viewer's machines only, and a create sends the pick", async () => {
  const f = await mount({}, { machines: CODEX_MACHINES });
  await f.pickRunsOn("account:home");
  await f.pickAgent("codex");
  await f.typeProject("/repo");
  expect(f.optionTexts("Runs on")).toEqual(["The machine's login", "Side job (not on Server)", "work-codex"]);
  expect(f.select("Runs on")!.querySelector("optgroup")!.label).toBe("Codex profiles");
  expect(f.runsOn()).toBe("");
  await f.pickRunsOn("codex:side");
  expect(f.lacking()).toBe("not on Server");
  const { args, sheet, agentRow } = await setTrigger(f);
  expect(args).toMatchObject({ agent_type: "codex", codex_profile: "side" });
  for (const key of ["cc_account", "claude_profile", "opencode_profile"]) expect(args[key]).toBeUndefined();
  expect(sheet).toContain("profile side");
  expect(agentRow).toContain("codex");
});

test("an edit from an OpenCode profile to a Codex one is one save and one undo, and a Codex profile set from the command line is selected", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "opencode", opencode_profile: "go" } }, { machines: CODEX_MACHINES });
  await f.pickAgent("codex");
  expect(f.host.textContent).toContain("profile go comes off");
  await f.pickRunsOn("codex:work-codex");
  await f.click(f.button("Save changes"));
  expect(f.row()).toMatchObject({ agent_type: "codex", codex_profile: "work-codex" });
  expect(f.row().opencode_profile).toBeUndefined();
  expect(undoEntry(getUndoHistory().items[0]!.id)).toBe(true);
  expect(f.row()).toMatchObject({ agent_type: "opencode", opencode_profile: "go" });
  expect(f.row().codex_profile).toBeUndefined();

  const held = await mount({ editTask: { ...base, agent_type: "codex", codex_profile: "retired" } }, { machines: CODEX_MACHINES });
  expect(held.runsOn()).toBe("codex:retired");
  expect(held.optionTexts("Runs on")).toContain("retired (no machine has it now)");
  await held.pickRunsOn("");
  await held.click(held.button("Save changes"));
  expect(held.row().codex_profile).toBeUndefined();
});

test("a teammate's Codex trigger shows no picker and no profile name, only that it is pinned", async () => {
  const f = await mount({ editTask: { ...base, agent_type: "codex", codex_profile: undefined, pinned: true } }, { viewer: "users_mate", machines: CODEX_MACHINES });
  expect(f.select("Runs on")).toBeNull();
  expect(f.host.textContent).toContain("Pinned by its owner");
  expect(f.host.textContent).not.toMatch(/side job|work-codex/i);
});

// "Runs on" is a row only when there is something to choose: the agent offers two ways to pay (its profiles, and for
// Claude the saved accounts, the machine's login counting as one account when none is saved), or the trigger already
// holds a pin, or the save takes one off. A machine is named only where the trigger can run and it lacks the choice.
const acct = (...names: string[]) => ({ devices: [{ device_id: "mac", label: "Studio", profiles: names.map((name) => ({ name })) }] });
const claudeOn = (...ids: string[]) => [{ ...MACHINES[0], claude_profiles: profileReport(ids) }];

test("the row is there from two ways to pay, per agent: one account alone has none, a profile beside the login has one", async () => {
  expect((await mount({}, { machines: [], accounts: { devices: [] } })).select("Runs on")).toBeNull();
  expect((await mount({}, { machines: claudeOn(), accounts: acct("work") })).select("Runs on")).toBeNull();
  expect((await mount({}, { machines: claudeOn(), accounts: acct("work", "home") })).select("Runs on")).not.toBeNull();
  expect((await mount({}, { machines: claudeOn("kimi"), accounts: { devices: [] } })).select("Runs on")).not.toBeNull();
  expect((await mount({}, { machines: claudeOn("kimi"), accounts: acct("work") })).select("Runs on")).not.toBeNull();
  const codex = async (ids: string[]) => { const f = await mount({}, { machines: [{ ...MACHINES[0], codex_profiles: ocReport(ids) }], accounts: acct("work", "home") }); await f.pickAgent("codex"); return f.select("Runs on"); };
  expect(await codex([])).toBeNull();
  expect(await codex(["side"])).not.toBeNull();
  const opencode = async (ids: string[]) => { const f = await mount({}, { machines: [{ ...MACHINES[0], opencode_profiles: ocReport(ids) }], accounts: acct("work", "home") }); await f.pickAgent("opencode"); return f.select("Runs on"); };
  expect(await opencode([])).toBeNull();
  expect(await opencode(["go"])).not.toBeNull();
});

test("a row shows where there is one way to pay when the trigger holds a pin, also one no machine reports, and when the save takes a pin off", async () => {
  const one = { machines: claudeOn(), accounts: acct("work") };
  expect((await mount({ editTask: { ...base, cc_account: "work" } }, one)).runsOn()).toBe("account:work");
  expect((await mount({ editTask: { ...base, cc_account: "retired" } }, one)).runsOn()).toBe("account:retired");
  expect((await mount({ editTask: base }, one)).select("Runs on")).toBeNull();
  // Moved to an agent with no pin to give: the note alone. Moved to one with a picker and nothing to choose: the picker with the note.
  const dropped = await mount({ editTask: { ...base, claude_profile: "kimi" } }, { machines: claudeOn("kimi"), accounts: { devices: [] } });
  await dropped.pickAgent("gemini");
  expect(dropped.select("Runs on")).toBeNull();
  expect(dropped.host.textContent).toContain("profile kimi comes off");
  const moved = await mount({ editTask: { ...base, claude_profile: "kimi" } }, { machines: claudeOn("kimi"), accounts: { devices: [] } });
  await moved.pickAgent("opencode");
  expect(moved.select("Runs on")).not.toBeNull();
  expect(moved.optionTexts("Runs on")).toEqual(["The machine's login"]);
  expect(moved.host.textContent).toContain("profile kimi comes off");
});

test("a trigger pinned by its owner keeps its line, a session's trigger has none, and a copy has the row only when it holds a pin or has a choice", async () => {
  const one = { machines: claudeOn(), accounts: acct("work") };
  const mate = await mount({ editTask: { ...base, cc_account: undefined, pinned: true } }, { ...one, viewer: "users_mate" });
  expect(mate.host.textContent).toContain("Pinned by its owner");
  expect(mate.select("Runs on")).toBeNull();
  const session = await mount({ editTask: { ...base, cc_account: "work", originating_conversation_id: "c1" } }, { machines: claudeOn("kimi"), accounts: acct("work", "home") });
  expect(session.select("Runs on")).toBeNull();
  expect(session.host.textContent).not.toContain("Runs on");
  expect((await mount({ seedTask: base }, one)).select("Runs on")).toBeNull();
  expect((await mount({ seedTask: { ...base, cc_account: "work" } }, one)).runsOn()).toBe("account:work");
  expect((await mount({ seedTask: { ...base, user_id: "users_other", cc_account: undefined, pinned: true } }, one)).select("Runs on")).toBeNull();
  expect((await mount({ seedTask: base }, { machines: claudeOn("kimi"), accounts: acct("work") })).select("Runs on")).not.toBeNull();
});

test("a machine is named only where the trigger can run: by its folder, by the machine it is bound to, and not when that is not known", async () => {
  const machines = [{ ...MACHINES[0], local_project_roots: ["/repo", "/mac-only"] }, MACHINES[1]];
  const on = async (project: string | undefined, roster = machines, edit: Record<string, unknown> = {}) => {
    const f = await mount(project === undefined ? { editTask: { ...base, ...edit } } : {}, { machines: roster });
    if (project !== undefined) await f.typeProject(project);
    return f;
  };
  // the folder both machines have: the run can land on either, so the one that lacks "home" is named
  expect((await on("/repo")).optionTexts("Runs on")).toContain("home (not on Server)");
  expect((await on("/repo")).optionTexts("Runs on")).toContain("Kimi coding (not on Server)");
  // a folder only the Mac has: the run cannot land on the Server, so it is not named
  const macOnly = await on("/mac-only");
  expect(macOnly.optionTexts("Runs on")).toEqual(["The machine's login", "home", "work", "claude-go", "Kimi coding"]);
  await macOnly.pickRunsOn("account:home");
  expect(macOnly.lacking()).toBeNull();
  // no folder: only the machines that are not remote can run it, and the Server is remote
  expect((await on("")).optionTexts("Runs on")).not.toContain("home (not on Server)");
  // a folder no machine has: unknown, so nothing is said
  expect((await on("/nowhere")).optionTexts("Runs on")).toEqual(["The machine's login", "home", "work", "claude-go", "Kimi coding"]);
  // no machine has reported its folders yet
  expect((await on("/repo", machines.map((m) => ({ ...m, local_project_roots: [] })))).optionTexts("Runs on")).not.toContain("home (not on Server)");
  // bound to a machine (made with `cast trigger add`): only that one can run it, whatever folder the form shows
  expect((await on(undefined, machines, { created_device_id: "srv", cc_account: "home" })).lacking()).toBe("not on Server");
  expect((await on(undefined, machines, { created_device_id: "mac", cc_account: "home" })).lacking()).toBeNull();
  expect((await on(undefined, machines, { created_device_id: "srv", project_path: "/mac-only", cc_account: "home" })).lacking()).toBe("not on Server");
  // a project trigger without a folder of the form's own: its folder is the server's to resolve
  const local = [machines[0]!, { ...MACHINES[1], is_remote: false }];
  expect((await on(undefined, local, { project_path: "", cc_account: "home" })).lacking()).toBe("not on Server");
  expect((await on(undefined, local, { project_id: "p1", project_spawn: true, project_path: "", cc_account: "home" })).lacking()).toBeNull();
});

test("the chosen one says it lacks the choice beside the box, with the refusal on hover, and a choice no machine lacks says nothing", async () => {
  const f = await mount({}, { machines: MACHINES });
  await f.typeProject("/repo");
  await f.pickRunsOn("account:work");
  expect(f.lacking()).toBeNull();
  expect(f.host.textContent).not.toContain("refuses");
  await f.pickRunsOn("account:home");
  expect(f.lacking()).toBe("not on Server");
  expect(f.optionTexts("Runs on")).toContain("home"); // the chosen option reads as the choice, the note stands beside it
  expect(f.host.textContent).not.toContain("A machine without it refuses the run");
  const held = await mount({ editTask: { ...base, cc_account: "retired" } }, { machines: MACHINES });
  expect(held.optionTexts("Runs on")).toContain("retired (no machine has it now)");
  expect(held.lacking()).toBeNull();
});

test("a copy of a project's trigger is not the project's, so with no folder it runs on the machines that are not remote", async () => {
  const local = [MACHINES[0]!, { ...MACHINES[1], is_remote: false }];
  const seedTask = { ...base, project_id: "p1", project_spawn: true, project_path: "", cc_account: "home" };
  expect((await mount({ seedTask }, { machines: local })).lacking()).toBe("not on Server");
});

test("one saved account on the Mac and another login on the Server: the row is there to choose", async () => {
  const accounts = { devices: [{ device_id: "mac", label: "Studio", active_email: "w@x.com", profiles: [{ name: "work", email: "w@x.com" }] }, { device_id: "srv", label: "Server", active_email: "s@x.com", profiles: [] }] };
  const f = await mount({}, { machines: MACHINES.map((m) => ({ ...m, claude_profiles: profileReport([]) })), accounts });
  await f.typeProject("/repo");
  expect(f.optionTexts("Runs on")).toEqual(["The machine's login", "work (not on Server)"]);
});

test("one machine that lacks the choice is named; two or more are a number, and the names are on the note's hover", async () => {
  const names = (n: number) => Array.from({ length: n }, (_, i) => `Worker ${i + 1}`);
  for (const [n, says] of [[0, null], [1, "not on Worker 1"], [2, "not on 2 machines"], [20, "not on 20 machines"]] as const) {
    const machines = [MACHINES[0]!, ...names(n).map((label, i) => ({ ...MACHINES[1]!, device_id: `w${i}`, label }))];
    const accounts = { devices: [ACCOUNTS.devices[0]!, ...names(n).map((label, i) => ({ ...ACCOUNTS.devices[1]!, device_id: `w${i}`, label }))] };
    const f = await mount({}, { machines, accounts });
    await f.typeProject("/repo");
    // in the list, which has no hover: an account, and a profile
    expect(f.optionTexts("Runs on")).toContain(says ? `home (${says})` : "home");
    expect(f.optionTexts("Runs on")).toContain(says ? `Kimi coding (${says})` : "Kimi coding");
    // beside the box
    await f.pickRunsOn("account:home");
    const note = [...f.host.querySelectorAll("span[title]")].find((e) => e.textContent?.startsWith("not on "));
    expect(note?.textContent ?? null).toBe(says);
    if (n === 1) expect(note!.getAttribute("title")).toBe("The run is refused there");
    if (n > 1) expect(note!.getAttribute("title")).toBe(`${names(n).join(", ")}\nThe run is refused there`);
    expect(f.select("Runs on")!.title).toBe(says ? `home (${says})` : "home");
  }
});
