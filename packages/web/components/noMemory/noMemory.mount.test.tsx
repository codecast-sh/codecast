// The web's controls for sessions without memory: the composer's switch beside Temporary (off by default, a line that follows the agent
// and opens the full words, the machine note, no switch once the session exists) and the header mark.
// Run: cd packages/web && bun test --isolate components/noMemory/noMemory.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/inbox", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, HTMLTextAreaElement: w.HTMLTextAreaElement, Element: w.Element, Node: w.Node,
  Event: w.Event, KeyboardEvent: w.KeyboardEvent, MouseEvent: w.MouseEvent, PointerEvent: w.MouseEvent, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  sessionStorage: w.sessionStorage, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});

// The two neighbours of the pills that need a router and a Convex client; neither is under test here.
mock.module("../calls/SessionCallPill", () => ({ SessionCallPill: () => null }));
mock.module("../browser/BrowserPaneOfferChip", () => ({ BrowserPaneOfferChip: () => null }));

const { useInboxStore } = await import("../../store/inboxStore");
const { NewSessionNoMemorySwitch } = await import("./NewSessionNoMemorySwitch");
const { NoMemoryPill } = await import("./NoMemoryPill");
const { NewSessionTemporarySwitch } = await import("../temporary/NewSessionTemporarySwitch");
const { createRoot } = await import("react-dom/client");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const st = () => useInboxStore.getState() as any;
const STUB = "stubnewsession";
const REAL = "k17nomemoryconversationid0000000";
const setLocale = (locale: string) => useInboxStore.setState({ clientState: { ui: { locale } } } as any);

beforeEach(() => {
  useInboxStore.setState({
    sessions: { [STUB]: { _id: STUB, agent_type: "claude_code" } }, conversations: { [STUB]: { _id: STUB, agent_type: "claude_code" } },
    temporarySettings: { idle_ms: 3_600_000, default_idle_ms: 3_600_000 }, machineRoster: [], machineRosterLive: false,
    clientState: { ui: { locale: "en" } },
  } as any);
});
afterEach(() => { document.body.innerHTML = ""; });

async function mount(el: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(el));
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
  return { container, q, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}
const conv = (id: string) => ({ _id: id }) as any;
const sw = (m: { q: (s: string) => HTMLElement | null }) => m.q('[role="switch"]')!;
const popover = () => document.body.querySelector("[data-no-memory-popover]") as HTMLElement | null;

describe("the composer's switch", () => {
  test("off by default, labelled No memory, with no line; a press turns it on for that stub only, and again turns it off", async () => {
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(sw(m).getAttribute("aria-checked")).toBe("false");
    expect(m.container.textContent).toBe("No memory");
    await act(async () => sw(m).click());
    expect(sw(m).getAttribute("aria-checked")).toBe("true");
    expect(st().sessions[STUB].no_memory).toBe(true);
    await act(async () => sw(m).click());
    expect(st().sessions[STUB].no_memory).toBeUndefined();
    await m.unmount();
  });

  test("on, one short line says what is off for the agent and that it is not a sandbox, and it follows a change of agent", async () => {
    st().setStubNoMemory(STUB, true);
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(m.container.textContent).toBe("No memoryClaude's own notes are off. Not a sandbox.");
    await act(async () => { st().setConversationAgent(STUB, "codex"); });
    expect(m.container.textContent).toBe("No memoryCodex's own notes are off. Not a sandbox.");
    await act(async () => { st().setConversationAgent(STUB, "gemini"); });
    expect(m.container.textContent).toBe("No memoryGemini's own notes are not turned off. Not a sandbox.");
    await m.unmount();
  });

  test("the line opens the full words on demand, naming what is and is not covered", async () => {
    st().setStubNoMemory(STUB, true);
    st().setConversationAgent(STUB, "codex");
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(popover()).toBeNull();
    await act(async () => m.q("[data-no-memory-details]")!.click());
    const text = popover()!.textContent!;
    expect(text).toContain("Codecast shows this session no other session, and shows it to no later one.");
    expect(text).toContain("Codex neither reads its memories nor makes new ones from this session.");
    expect(text).toContain("AGENTS.md still loads.");
    expect(text).toContain("This is not a sandbox. The agent can still open old transcripts and notes as files.");
    await m.unmount();
  });

  test("an agent with no switch says plainly that its own notes are not turned off", async () => {
    st().setStubNoMemory(STUB, true);
    st().setConversationAgent(STUB, "cursor");
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    await act(async () => m.q("[data-no-memory-details]")!.click());
    expect(popover()!.textContent).toContain("Cursor's own notes are not turned off.");
    await m.unmount();
  });

  test("it reads in Simplified Chinese", async () => {
    setLocale("zh-CN");
    st().setStubNoMemory(STUB, true);
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(m.container.textContent).toBe("无记忆Claude 自己的笔记已关闭。这不是沙箱。");
    await m.unmount();
  });

  test("independent of Temporary: both on, either, or none", async () => {
    const m = await mount(<><NewSessionTemporarySwitch conversation={conv(STUB)} /><NewSessionNoMemorySwitch conversation={conv(STUB)} /></>);
    const [temporary, noMemory] = [...m.container.querySelectorAll('[role="switch"]')] as HTMLElement[];
    await act(async () => noMemory.click());
    expect(st().sessions[STUB].no_memory).toBe(true);
    expect(st().sessions[STUB]._temporary).toBeUndefined();
    await act(async () => temporary.click());
    expect(st().sessions[STUB]).toMatchObject({ no_memory: true, _temporary: true });
    await act(async () => noMemory.click());
    expect(st().sessions[STUB].no_memory).toBeUndefined();
    expect(st().sessions[STUB]._temporary).toBe(true);
    await m.unmount();
  });

  test("once the session exists it has no switch", async () => {
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(REAL)} />);
    expect(m.container.innerHTML).toBe("");
    await m.unmount();
  });
});

describe("a machine that does not report support", () => {
  const roster = (settings?: Record<string, unknown>, live = true) => useInboxStore.setState({ machineRoster: [{ device_id: "dev1", display_name: "Studio", online: true, settings }], machineRosterLive: live } as any);
  const withTarget = () => st().setSessionTargetDevice(STUB, "dev1");

  test("is named beside the switch, in few words, once the roster is live and the switch is on", async () => {
    roster({});
    withTarget();
    st().setStubNoMemory(STUB, true);
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(m.q("[data-no-memory-machine]")!.textContent).toBe("Studio does not report support for this yet. Update Codecast there.");
    await m.unmount();
  });
  test("is not named for a machine that says it can, a roster not yet read live, an unknown machine or a switch that is off", async () => {
    for (const [settings, live, on] of [[{ no_memory_launch: true }, true, true], [{}, false, true], [{}, true, false]] as const) {
      roster(settings as any, live);
      withTarget();
      st().setStubNoMemory(STUB, on);
      const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
      expect(m.q("[data-no-memory-machine]")).toBeNull();
      await m.unmount();
    }
    roster({});
    st().setSessionTargetDevice(STUB, "another");
    st().setStubNoMemory(STUB, true);
    const m = await mount(<NewSessionNoMemorySwitch conversation={conv(STUB)} />);
    expect(m.q("[data-no-memory-machine]")).toBeNull();
    await m.unmount();
  });
});

describe("the header mark", () => {
  test("a session with memory draws nothing; one without draws the mark, from its list row or its open page", async () => {
    st().syncRecord("sessions", REAL, { _id: REAL, agent_type: "claude_code" });
    let m = await mount(<NoMemoryPill conversationId={REAL} />);
    expect(m.container.innerHTML).toBe("");
    await m.unmount();
    st().syncRecord("sessions", REAL, { _id: REAL, agent_type: "claude_code", no_memory: true });
    m = await mount(<NoMemoryPill conversationId={REAL} />);
    expect(m.q("[data-no-memory-pill]")!.textContent).toBe("No memory");
    await m.unmount();
    useInboxStore.setState({ sessions: {}, conversations: { [REAL]: { _id: REAL, agent_type: "codex", no_memory: true } } } as any);
    m = await mount(<NoMemoryPill conversationId={REAL} />);
    expect(m.q("[data-no-memory-pill]")).not.toBeNull();
    await m.unmount();
  });

  test("a new-session stub shows it at once from its own row, before the server answers", async () => {
    st().setStubNoMemory(STUB, true);
    const m = await mount(<NoMemoryPill conversationId={STUB} />);
    expect(m.q("[data-no-memory-pill]")).not.toBeNull();
    await m.unmount();
  });

  test("it says what it means for the agent the session runs on, on demand", async () => {
    st().syncRecord("sessions", REAL, { _id: REAL, agent_type: "codex", no_memory: true });
    const m = await mount(<NoMemoryPill conversationId={REAL} />);
    await act(async () => m.q("[data-no-memory-details]")!.click());
    expect(popover()!.textContent).toContain("Codex neither reads its memories");
    await m.unmount();
  });

  // The real pills component (SessionTitlePills), with a session that is both without memory and temporary: both marks draw, No memory first.
  test("the header's pills list it before the Temporary marker", async () => {
    st().syncRecord("sessions", REAL, { _id: REAL, agent_type: "claude_code", no_memory: true });
    useInboxStore.setState({ temporarySessions: { [REAL]: { _id: REAL, conversation_id: REAL, phase: "active", created_at: Date.now() } } } as any);
    const { SessionTitlePills } = await import("../temporary/SessionTitlePills");
    const m = await mount(<SessionTitlePills conversationId={REAL} title="Both" messages={3} />);
    const order = [...m.container.querySelectorAll("[data-no-memory-pill], [data-temporary-pill]")].map((e) => (e.hasAttribute("data-no-memory-pill") ? "no-memory" : "temporary"));
    expect(order).toEqual(["no-memory", "temporary"]);
    await m.unmount();
    useInboxStore.setState({ temporarySessions: {} } as any);
  });
});
