// Workspace starts (Modern's Experimental switch): the rail's one-press
// starts, and the composer row's switch, pin and prompt guess.
// Run: cd packages/web && bun test --isolate components/starts/WorkspaceStarts.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, Profiler, type ReactNode } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";
import type { VisualStyle } from "../ThemeProvider";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { ThemeContext } = await import("../ThemeProvider");
const { useInboxStore } = await import("../../store/inboxStore");
// The rail reads the recent folders its starts are drawn from once; the read
// itself needs a Convex client (hooks/__tests__/useRecentProjectsOnce covers
// it), so this file records what the rail asks for and fails on a
// subscription.
let reads: boolean[] = [];
let feeds = 0;
const realFeed = { ...(await import("../../hooks/useRecentProjectsFeed")) };
mock.module("../../hooks/useRecentProjectsFeed", () => ({
  ...realFeed,
  useRecentProjectsFeed: () => { feeds++; return undefined; },
  useRecentProjectsOnce: (enabled: boolean) => { reads.push(enabled); },
}));
const { ComposeStartRow, RailWorkspaceStarts } = await import("./WorkspaceStarts");

const LB = "/u/a/GitHub/littlebird";
const CC = "/u/a/code/codecast";
const STUB = "stub-starts-1";

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;
const initial = useInboxStore.getState();
const real = { openCompose: initial.openCompose, updateClientUI: initial.updateClientUI, updateSessionProject: initial.updateSessionProject };

function seed(ui: Record<string, unknown>) {
  useInboxStore.setState({
    teams: [{ _id: "tLB", name: "Littlebird" }, { _id: "tCC", name: "Codecast" }],
    recentProjects: [{ path: LB, team_id: "tLB" }, { path: CC, team_id: "tCC" }] as any,
    machineRoster: [{ device_id: "studio", label: "Mac Studio", local_project_roots: [LB, CC] }] as any,
    clientState: { ...useInboxStore.getState().clientState, ui: { modern_style: true, ...ui } } as any,
    sessions: { [STUB]: { _id: STUB, project_path: CC, target_device_id: "studio", agent_type: "claude_code" } } as any,
    drafts: {},
    // The pin's write, without the server dispatch a real action would queue.
    updateClientUI: ((partial: Record<string, unknown>) => {
      const s = useInboxStore.getState();
      useInboxStore.setState({ clientState: { ...s.clientState, ui: { ...s.clientState.ui, ...partial } } as any });
    }) as typeof real.updateClientUI,
  });
}

beforeEach(() => seed({ modern_experimental: true }));
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
  useInboxStore.setState(real);
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

async function mount(node: ReactNode, style: VisualStyle = "modern") {
  root = createRoot(host);
  await act(() => root!.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
      {node}
    </ThemeContext.Provider>,
  ));
}

const chips = () => [...host.querySelectorAll<HTMLButtonElement>("[data-compose-starts] [data-start]")];
const row = () => useInboxStore.getState().sessions[STUB] as any;

describe("the rail's workspace starts", () => {
  test("one press opens the composer on that workspace's folder", async () => {
    const opened: unknown[] = [];
    useInboxStore.setState({ openCompose: ((_q: unknown, ctx: unknown) => { opened.push(ctx); }) as typeof real.openCompose });
    await mount(<RailWorkspaceStarts />);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>("[data-rail-starts] [data-start]")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["New session in Littlebird", "New session in Codecast"]);
    await act(() => buttons[0].click());
    expect(opened).toEqual([{ projectPath: LB, gitRoot: LB, launch: {} }]);
  });

  test("reads the recent folders once, also before any are known, and never subscribes to them", async () => {
    reads = []; feeds = 0;
    useInboxStore.setState({ recentProjects: [] });
    await mount(<RailWorkspaceStarts />);
    expect(host.querySelector("[data-start]")).toBeNull();
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.every(Boolean)).toBe(true);
    await act(() => root!.unmount());
    seed({ modern_experimental: true });
    await mount(<RailWorkspaceStarts />);
    expect(host.querySelectorAll("[data-rail-starts] [data-start]")).toHaveLength(2);
    expect(feeds).toBe(0);
  });

  test("with the switch off the rail reads nothing", async () => {
    reads = []; feeds = 0;
    seed({});
    useInboxStore.setState({ recentProjects: [] });
    await mount(<RailWorkspaceStarts />);
    expect(reads).toEqual([]);
    expect(feeds).toBe(0);
  });

  test("a person with no team reads nothing", async () => {
    reads = []; feeds = 0;
    useInboxStore.setState({ teams: [] });
    await mount(<RailWorkspaceStarts />);
    expect(host.querySelector("[data-start]")).toBeNull();
    expect(reads.some(Boolean)).toBe(false);
    expect(feeds).toBe(0);
  });

  test("a saved start opens with its machine, agent, model and effort", async () => {
    seed({ modern_experimental: true, workspace_starts: { tCC: { project: CC, device: "studio", agent: "codex", model: "gpt-5", effort: "high" } } });
    const opened: unknown[] = [];
    useInboxStore.setState({ openCompose: ((_q: unknown, ctx: unknown) => { opened.push(ctx); }) as typeof real.openCompose });
    await mount(<RailWorkspaceStarts />);
    await act(() => host.querySelector<HTMLButtonElement>('[data-rail-starts] [data-start="tCC"]')!.click());
    expect(opened).toEqual([{ projectPath: CC, gitRoot: CC, agentType: "codex", launch: { deviceId: "studio", model: "gpt-5", effort: "high" } }]);
  });

  test("a machine's heartbeat redraws nothing, switch on or off; a change to its folders does", async () => {
    let commits = 0;
    const beat = (patch: Record<string, unknown>) => act(() => useInboxStore.setState({
      machineRoster: [{ device_id: "studio", label: "Mac Studio", local_project_roots: [LB, CC], ...patch }] as any,
    }));
    const counted = <Profiler id="rail" onRender={() => { commits++; }}><RailWorkspaceStarts /></Profiler>;
    seed({});
    await mount(counted);
    commits = 0;
    for (let i = 0; i < 5; i++) await beat({ last_seen: i, online: i % 2 === 0 });
    await beat({ local_project_roots: [LB] });
    expect(commits).toBe(0);
    await act(() => root!.unmount());

    seed({ modern_experimental: true });
    await mount(counted);
    commits = 0;
    for (let i = 0; i < 5; i++) await beat({ last_seen: i, online: i % 2 === 0 });
    expect(commits).toBe(0);
    expect(host.querySelectorAll("[data-rail-starts] [data-start]")).toHaveLength(2);
    await beat({ local_project_roots: [LB] });
    expect(commits).toBeGreaterThan(0);
    expect([...host.querySelectorAll("[data-rail-starts] [data-start]")].map((b) => b.getAttribute("data-start"))).toEqual(["tLB"]);
  });

  test("drawn under Modern with the switch on; nothing without the switch, or outside Modern", async () => {
    await mount(<><RailWorkspaceStarts /><ComposeStartRow conversationId={STUB} /></>);
    expect(host.querySelectorAll("[data-rail-starts] [data-start]")).toHaveLength(2);
    expect(chips()).toHaveLength(2);
    await act(() => root!.unmount());
    seed({});
    await mount(<><RailWorkspaceStarts /><ComposeStartRow conversationId={STUB} /></>);
    expect(host.querySelector("[data-start]")).toBeNull();
    for (const style of ["classic", "minimal"] as const) {
      await act(() => root!.unmount());
      seed({ modern_experimental: true });
      await mount(<><RailWorkspaceStarts /><ComposeStartRow conversationId={STUB} /></>, style);
      expect(host.querySelector("[data-start]")).toBeNull();
    }
  });
});

describe("the composer's start row", () => {
  test("marks the workspace of the folder and switches on a press", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    expect(chips().map((c) => [c.textContent, c.getAttribute("aria-checked")])).toEqual([["Littlebird", "false"], ["Codecast", "true"]]);
    await act(() => chips()[0].click());
    expect(row().project_path).toBe(LB);
    expect(row()._start_picked).toBe(true);
    expect(chips()[0].getAttribute("aria-checked")).toBe("true");
  });

  test("follows the workspace the prompt names, until the person picks one", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "the leave banner overlaps in littlebird" } } as any }));
    expect(row().project_path).toBe(LB);
    expect(host.querySelector('[data-start="tLB"] [data-start-guessed]')).not.toBeNull();
    // A hand pick ends the following.
    await act(() => chips()[1].click());
    expect(row().project_path).toBe(CC);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "littlebird, again" } } as any }));
    expect(row().project_path).toBe(CC);
    expect(host.querySelector("[data-start-guessed]")).toBeNull();
  });

  test("a folder the person moved back stays put through a reopened composer and more typing", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "the leave banner overlaps in littlebird" } } as any }));
    expect(row().project_path).toBe(LB);
    // The person moves it back in the project picker.
    await act(() => useInboxStore.getState().updateSessionProject(STUB, CC));
    expect(row().project_path).toBe(CC);
    expect(row()._start_picked).toBe(true);
    // The composer is closed and opened again, and the prompt edited.
    await act(() => root!.unmount());
    await mount(<ComposeStartRow conversationId={STUB} />);
    expect(row().project_path).toBe(CC);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "the leave banner overlaps in littlebird, on phones" } } as any }));
    expect(row().project_path).toBe(CC);
    expect(host.querySelector("[data-start-guessed]")).toBeNull();
  });

  test("a guess is undone when the prompt stops naming the workspace, and never after the person chose", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "the leave banner overlaps in littlebird" } } as any }));
    expect(row().project_path).toBe(LB);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "the leave banner overlaps" } } as any }));
    expect(row().project_path).toBe(CC);
    expect(row()._start_picked).toBeUndefined();
    expect(host.querySelector("[data-start-guessed]")).toBeNull();
    expect(chips().map((c) => c.getAttribute("aria-checked"))).toEqual(["false", "true"]);
    // Named again, it follows again; once the person takes that folder as
    // their own (the chip), losing the name moves nothing.
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "littlebird banner" } } as any }));
    expect(row().project_path).toBe(LB);
    await act(() => chips()[0].click());
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "banner" } } as any }));
    expect(row().project_path).toBe(LB);
  });

  test("a session that already exists is never moved by its prompt, and draws no row", async () => {
    const REAL = "jx7000000000000000000000realsess"; // 32 chars => a created session
    useInboxStore.setState({ sessions: { [REAL]: { _id: REAL, project_path: CC, target_device_id: "studio", agent_type: "claude_code", message_count: 0 } } as any });
    const moves: unknown[] = [];
    useInboxStore.setState({ updateSessionProject: ((...a: unknown[]) => { moves.push(a); }) as typeof real.updateSessionProject });
    await mount(<ComposeStartRow conversationId={REAL} />);
    await act(() => useInboxStore.setState({ drafts: { [REAL]: { draft_message: "the leave banner overlaps in littlebird" } } as any }));
    expect(moves).toEqual([]);
    expect((useInboxStore.getState().sessions[REAL] as any).project_path).toBe(CC);
    expect(host.querySelector("[data-compose-starts]")).toBeNull();
  });

  test("the guessed mark holds through a reopened composer", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "littlebird sync" } } as any }));
    await act(() => root!.unmount());
    await mount(<ComposeStartRow conversationId={STUB} />);
    expect(row().project_path).toBe(LB);
    expect(row()._start_picked).toBeUndefined();
    expect(host.querySelector('[data-start="tLB"] [data-start-guessed]')).not.toBeNull();
  });

  test("a guess moves the folder only: the machine, agent, model and effort the person set stay", async () => {
    seed({ modern_experimental: true, workspace_starts: { tLB: { project: LB, device: "laptop", agent: "codex", model: "gpt-5", effort: "low" } } });
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB, project_path: CC, target_device_id: "cloud", picked_device_id: "cloud", agent_type: "claude_code", model: "claude-fable-5-2", effort: "high" } } as any });
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "littlebird: the sync drops rows" } } as any }));
    expect(row()).toMatchObject({ project_path: LB, picked_device_id: "cloud", target_device_id: "cloud", agent_type: "claude_code", model: "claude-fable-5-2", effort: "high" });
    // The chip is the person asking for that workspace's saved start, all of it.
    await act(() => chips()[0].click());
    expect(row()).toMatchObject({ project_path: LB, picked_device_id: "laptop", agent_type: "codex", model: "gpt-5", effort: "low" });
  });

  test("a screenshot framed over an app opens on that app's workspace; the prompt's own words win over it", async () => {
    useInboxStore.getState().stampStubStart(STUB, { hint: "Littlebird" });
    await mount(<ComposeStartRow conversationId={STUB} />);
    expect(row().project_path).toBe(LB);
    expect(host.querySelector('[data-start="tLB"] [data-start-guessed]')).not.toBeNull();
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "this is how codecast should draw it" } } as any }));
    expect(row().project_path).toBe(CC);
    // The prompt stops naming one: the screenshot's app is what is left to go by.
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "this is how it should draw" } } as any }));
    expect(row().project_path).toBe(LB);
    expect(host.querySelector('[data-start="tLB"] [data-start-guessed]')).not.toBeNull();
  });

  test("a start opened by name is not moved by the prompt", async () => {
    useInboxStore.getState().stampStubStart(STUB, { picked: true });
    await mount(<ComposeStartRow conversationId={STUB} />);
    await act(() => useInboxStore.setState({ drafts: { [STUB]: { draft_message: "something in littlebird" } } as any }));
    expect(row().project_path).toBe(CC);
  });

  test("the pin saves what is set as the workspace's start, and a second press clears it", async () => {
    await mount(<ComposeStartRow conversationId={STUB} />);
    const pin = () => host.querySelector<HTMLButtonElement>("[data-start-pin]")!;
    expect(pin().textContent).toBe("Make default");
    await act(() => pin().click());
    expect(useInboxStore.getState().clientState.ui?.workspace_starts).toEqual({ tCC: { project: CC, device: "studio", agent: "claude_code" } });
    expect(pin().textContent).toBe("Codecast default");
    expect(pin().getAttribute("aria-pressed")).toBe("true");
    await act(() => pin().click());
    expect(useInboxStore.getState().clientState.ui?.workspace_starts).toEqual({});
    expect(pin().textContent).toBe("Make default");
  });
});
