// A copy of a pinned trigger shows the pin it will carry (the server takes it off the original), and only while the
// copy is on an agent that can take one. The form never lets a person type an account.
import { expect, test } from "bun:test";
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
const pinned = { _id: "tr1", short_id: "tr-1", user_id: "users_samvit", title: "Daily sweep", prompt: "Sweep", schedule_type: "recurring", interval_ms: 86_400_000, status: "scheduled", agent_type: "claude", cc_account: "work", mode: "apply", project_path: "/repo" };

async function mount(props: Record<string, unknown>) {
  useInboxStore.setState({ currentUser: { _id: "users_samvit" } } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(
    <ConvexProvider client={convex}>
      <MemoryRouter initialEntries={["/triggers"]}><TriggerForm onClose={() => {}} {...props} /></MemoryRouter>
    </ConvexProvider>,
  ));
  // Radix's focus scope sends its unmount event a tick after the dialog leaves: wait it out before the globals go back.
  return { host, unmount: async () => { await act(async () => root.unmount()); await new Promise((r) => setTimeout(r, 10)); host.remove(); } };
}
const runsOn = (host: HTMLElement) => (host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement | null)?.value;
const choose = (host: HTMLElement, label: string, value: string) => act(async () => {
  const el = host.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
});

test("a copy shows the pin it carries, and drops it with the agent that cannot take it", async () => {
  const f = await mount({ seedTask: pinned });
  expect(runsOn(f.host)).toBe("account:work");
  await choose(f.host, "Agent", "codex");
  expect(runsOn(f.host)).toBeUndefined();
  await f.unmount();
});

test("a copy of a teammate's pinned trigger says it has no pin, and sends none", async () => {
  const f = await mount({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } });
  expect(runsOn(f.host)).toBe("");
  expect([...f.host.querySelectorAll("span")].some((s) => s.textContent === "no pin")).toBe(true);
  await f.unmount();
});

test("a new trigger shows none, and an edit shows the pin it carries in the control that takes it off", async () => {
  const fresh = await mount({});
  expect(runsOn(fresh.host)).toBe("");
  await fresh.unmount();
  const edit = await mount({ editTask: pinned });
  expect(runsOn(edit.host)).toBe("account:work");
  await choose(edit.host, "Runs on", "");
  expect(runsOn(edit.host)).toBe("");
  await edit.unmount();
});

let review = ""; // what the confirm sheet said
// The server takes the pin off the original the copy names: the form sends that name, and only while the copy shows a pin.
async function submitted(props: Record<string, unknown>, switchToCodex = false, removePin = false, whileReviewing?: () => void) {
  const sent: any[] = [];
  const real = convex.mutation.bind(convex);
  (convex as any).mutation = async (_ref: unknown, args: any) => { sent.push(args); return { task_id: "new", short_id: "tr-9" }; };
  try {
    const f = await mount(props);
    if (switchToCodex) await choose(f.host, "Agent", "codex");
    if (removePin) await choose(f.host, "Runs on", "");
    await act(async () => ([...f.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Set trigger") as HTMLButtonElement).click());
    review = document.body.querySelector("[data-switch-row]")?.parentElement?.textContent ?? "";
    if (whileReviewing) await act(async () => whileReviewing());
    const confirm = [...document.body.querySelectorAll("button")].find((b) => /^(Set trigger|Confirm|Start|Arm)/.test(b.textContent?.trim() ?? "") && !f.host.contains(b));
    await act(async () => (confirm as HTMLButtonElement).click());
    await f.unmount();
  } finally {
    (convex as any).mutation = real;
  }
  return sent;
}

test("a copy of my pinned trigger names the original so the server copies its pin, and a copy that dropped the pin does not", async () => {
  expect((await submitted({ seedTask: pinned }))[0]).toMatchObject({ copy_of: { task_id: "tr1", cc_account: "work" }, agent_type: "claude" });
  expect((await submitted({ seedTask: pinned }, true))[0].copy_of).toEqual({ task_id: "tr1" });
  expect((await submitted({ seedTask: { ...pinned, user_id: "users_other", cc_account: undefined, pinned: true } }))[0].copy_of).toEqual({ task_id: "tr1" });
});

test("a copy whose pin the person took off carries no account: the pin decides who pays", async () => {
  const sent = (await submitted({ seedTask: pinned }, false, true))[0];
  expect(sent).toMatchObject({ agent_type: "claude" });
  expect([sent.copy_of, sent.cc_account, sent.claude_profile]).toEqual([{ task_id: "tr1" }, undefined, undefined]);
});

test("a copy sends the pin its review showed, though the original's changes while the review is open", async () => {
  const sent = (await submitted({ seedTask: pinned }, false, false, () => useInboxStore.setState({ agentTasks: { tr1: { ...pinned, cc_account: "spare" } } } as any)))[0];
  expect(review).toContain("account work");
  expect(sent.copy_of).toEqual({ task_id: "tr1", cc_account: "work" });
  // The next review shows the pin as it is by then.
  await submitted({ seedTask: pinned });
  expect(review).toContain("account spare");
  useInboxStore.setState({ agentTasks: {} } as any);
});

test("a copy keeps the definition its original runs as, leaves the agent to it, and says what it holds the runs to", async () => {
  const user = "users_samvit";
  const scout = { _id: "ad1", short_id: "ad-1", name: "scout", description: "d", mode: "propose", disallowed_tools: ["WebFetch"], user_id: user, workspace: `user:${user}`, created_at: 1, updated_at: 1 };
  useInboxStore.setState({ agentDefinitions: { ad1: scout } } as any);
  const seedTask = { ...pinned, agent_type: undefined, agent_definition: "scout" };
  const f = await mount({ seedTask });
  expect(f.host.textContent).toContain("scout");
  expect(f.host.textContent).toContain("read-only");
  expect(f.host.textContent).toContain("without: WebFetch");
  await f.unmount();
  const [sent] = await submitted({ seedTask });
  expect(sent).toMatchObject({ mode: "apply", agent_definition: "scout", copy_of: { task_id: "tr1", cc_account: "work" } });
  expect("agent_type" in sent).toBe(false);
  expect(review).toContain("scout, read-only");
  expect(review).toContain("Reports only");
  // Another agent, picked by hand, cannot hold a read-only definition: the form says so and sets nothing.
  const g = await mount({ seedTask });
  await choose(g.host, "Agent", "codex");
  expect(g.host.querySelector('[role="alert"]')?.textContent).toContain('definition "scout" is read-only');
  await g.unmount();
  useInboxStore.setState({ agentDefinitions: {} } as any);
});

// An OpenCode profile is set from the command line: the form has no picker for it, so it shows it, keeps it, and says
// what the agent change does to it.
const opencodePinned = { ...pinned, agent_type: "opencode", cc_account: undefined, opencode_profile: "go" };

test("an edit shows the OpenCode profile it holds as its own choice, and the machine's login takes it off", async () => {
  const f = await mount({ editTask: opencodePinned });
  const select = f.host.querySelector('select[aria-label="Runs on"]') as HTMLSelectElement;
  expect(select.selectedOptions[0].textContent).toBe("profile go");
  await choose(f.host, "Runs on", "");
  expect(runsOn(f.host)).toBe("");
  await f.unmount();
});

test("an edit that leaves the agent alone sends no pin, so the profile stays, and a pick of the held choice changes nothing", async () => {
  const sent: any[] = [];
  const state = useInboxStore.getState();
  const real = state.editTrigger;
  useInboxStore.setState({ agentTasks: { tr1: opencodePinned }, editTrigger: (id: string, fields: any) => { sent.push(fields); return true; } } as any);
  try {
    const f = await mount({ editTask: opencodePinned });
    await choose(f.host, "Runs on", "held:other");
    expect(runsOn(f.host)).toBe("held:other");
    await act(async () => ([...f.host.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save changes") as HTMLButtonElement).click());
    await f.unmount();
  } finally {
    useInboxStore.setState({ agentTasks: {}, editTrigger: real } as any);
  }
  expect(sent).toHaveLength(1);
  for (const key of ["cc_account", "claude_profile", "codex_profile", "opencode_profile"]) expect(key in sent[0]).toBe(false);
});

test("a change to an agent the profile is not for is refused in plain words until the profile is taken off", async () => {
  const f = await mount({ editTask: opencodePinned });
  await choose(f.host, "Agent", "claude");
  const alert = f.host.querySelector('[role="alert"]')?.textContent ?? "";
  expect(alert).toContain("claude runs take no OpenCode profile");
  expect(alert).not.toContain("--");
  await choose(f.host, "Runs on", "");
  expect(f.host.querySelector('[role="alert"]')).toBeNull();
  await f.unmount();
});

test("a copy of my OpenCode trigger names the original so the server copies its profile", async () => {
  expect((await submitted({ seedTask: opencodePinned }))[0]).toMatchObject({ copy_of: { task_id: "tr1", opencode_profile: "go" }, agent_type: "opencode" });
});
