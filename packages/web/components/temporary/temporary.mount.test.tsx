// A temporary session's controls on web: the header marker with Keep and Delete now (through the shared review), the one-line notice
// with its dismiss, the composer's Temporary switch, and the Settings section with the idle limit and Recently expired.
// Run: cd packages/web && bun test --isolate components/temporary/temporary.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/settings/profile", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, HTMLTextAreaElement: w.HTMLTextAreaElement, Element: w.Element, Node: w.Node,
  Event: w.Event, KeyboardEvent: w.KeyboardEvent, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
  sessionStorage: w.sessionStorage, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});

const { useInboxStore } = await import("../../store/inboxStore");
const { tailSignature } = await import("@codecast/shared/contracts/temporarySessions");
const { TemporaryPill } = await import("./TemporaryPill");
const { TemporaryNotice } = await import("./TemporaryNotice");
const { NewSessionTemporarySwitch } = await import("./NewSessionTemporarySwitch");
const { TemporarySessionsSection } = await import("../settings/TemporarySessionsSection");
const { agentMustStop, offersMakeTemporary } = await import("./temporaryRules");
const { createRoot } = await import("react-dom/client");
const { SessionLifecycleItems } = await import("../menus/SessionLifecycleItems");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../ui/dropdown-menu");
const { useTemporaryMark } = await import("../../hooks/useTemporarySessions");

afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const ID = "k17temporaryconversationid000000";
const HOUR = 3_600_000;
const st = () => useInboxStore.getState();
const owner = {};
let calls: Array<{ action: string; args: any[] }>;
let presses: any[];

beforeEach(() => {
  calls = [];
  presses = [];
  useInboxStore.setState({
    temporarySessions: {}, temporarySettings: { idle_ms: HOUR, default_idle_ms: HOUR }, pending: {},
    sessions: { [ID]: { _id: ID, updated_at: Date.now() - 10 * 60_000 } }, conversations: { [ID]: { _id: ID } },
    clientState: { ui: { locale: "en" } },
  } as any);
  st()._setDispatch(async (action: string, args: any[], _patches: any, result: any) => { calls.push({ action, args }); presses.push(result?.press); return null; }, { owner });
});
afterEach(() => st()._clearDispatch(owner));

async function mount(el: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(el));
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
  return { container, q, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const open = (trigger: HTMLElement) => act(async () => { trigger.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const body = (sel: string) => document.body.querySelector(sel) as HTMLElement | null;
const item = (text: string) => [...document.body.querySelectorAll('[role="menuitem"]')].find((n) => n.textContent === text) as HTMLElement | undefined;

describe("the header marker", () => {
  test("an ordinary session draws nothing", async () => {
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    expect(m.container.innerHTML).toBe("");
    await m.unmount();
  });

  test("a temporary one says how long until it expires, counted from its last activity", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 20 * 60_000 } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    expect(m.q("[data-temporary-pill]")!.textContent).toBe("Expires in 50 minutes");
    await m.unmount();
  });

  test("Keep is one press and writes through the store", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Keep")!.click());
    await tick();
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
    expect(st().temporarySessions[ID]).toBeUndefined();
    await m.unmount();
  });

  test("Delete now opens the shared review first and writes only from its confirm", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(calls).toEqual([]);
    expect(st().temporarySessions[ID].phase).toBe("active");
    expect(body("[data-switch-review]")).not.toBeNull();
    expect(body('[data-switch-figure="messages"]')!.textContent).toBe("4");
    expect(body("[data-switch-confirm]")!.textContent).toStartWith("Delete now");
    await act(async () => body("[data-switch-cancel]")!.click());
    expect(body("[data-switch-review]")).toBeNull();
    expect(calls).toEqual([]);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    await act(async () => body("[data-switch-confirm]")!.click());
    await tick();
    expect(calls).toEqual([{ action: "deleteTemporaryNow", args: [ID] }]);
    expect(st().temporarySessions[ID].phase).toBe("expired");
    await m.unmount();
  });

  test("closing the review without confirming lets go of the witness it took, so a later press names what the window holds then", async () => {
    useInboxStore.setState({
      temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } },
      sessions: { [ID]: { _id: ID, message_count: 0, updated_at: Date.now() } }, conversations: { [ID]: { _id: ID, message_count: 0 } }, messages: {},
    } as any);
    const { __temporarySimSlots } = await import("../../store/temporarySlice");
    const held = () => __temporarySimSlots().get().heldDelete.get(ID);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={0} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(held()).toBeDefined();
    await act(async () => body("[data-switch-cancel]")!.click());
    await tick();
    expect(held()).toBeUndefined();
    await m.unmount();
  });

  // The view switches to another conversation in place (the same component, new props): the review that was open on A is not an
  // offer to delete B. Keyed by the conversation, as SessionTitlePills does, or not keyed, as a parent that drops the key would.
  for (const keyed of [false, true]) {
    test(`a review opened on one session never deletes another the view switched to (${keyed ? "keyed by conversation" : "no key"})`, async () => {
      const B = "jx" + "b".repeat(30);
      const row = (id: string) => ({ _id: id, conversation_id: id, phase: "active", created_at: Date.now(), rev: 1 });
      const base = (id: string) => ({ _id: id, message_count: 0, updated_at: Date.now() });
      useInboxStore.setState({ temporarySessions: { [ID]: row(ID), [B]: row(B) }, sessions: { [ID]: base(ID), [B]: base(B) }, conversations: { [ID]: base(ID), [B]: base(B) }, messages: {} } as any);
      let swap: (id: string) => void = () => {};
      const { useState } = await import("react");
      function Host() { const [id, set] = useState(ID); swap = set; return <TemporaryPill key={keyed ? id : "same"} conversationId={id} title={id === ID ? "First" : "Second"} messages={0} />; }
      const m = await mount(<Host />);
      await open(m.q("[data-temporary-pill]")!);
      await act(async () => item("Delete now")!.click());
      await tick();
      expect(body("[data-switch-review]")).not.toBeNull();
      await act(async () => swap(B));
      await tick();
      expect(body("[data-switch-review]")).toBeNull();
      expect(calls).toEqual([]);
      expect(st().temporarySessions[ID].phase).toBe("active");
      expect(st().temporarySessions[B].phase).toBe("active");
      // The other session's own Delete now opens a review of its own and presses its own id.
      await open(m.q("[data-temporary-pill]")!);
      await act(async () => item("Delete now")!.click());
      await tick();
      await act(async () => body("[data-switch-confirm]")!.click());
      await tick();
      expect(calls.map((c) => c.args[0])).toEqual([B]);
      await m.unmount();
    });
  }

  test("the header's pills key the marker by conversation, so a view switched in place never carries one session's dialog to another", async () => {
    const source = await Bun.file(new URL("./SessionTitlePills.tsx", import.meta.url)).text();
    expect(source).toContain("<TemporaryPill key={conversationId} conversationId={conversationId}");
  });

  test("a review open when the session leaves its clock does not come back when the session turns temporary again", async () => {
    const active = { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() };
    useInboxStore.setState({ temporarySessions: { [ID]: active }, sessions: { [ID]: { _id: ID, message_count: 0, updated_at: Date.now() } }, conversations: { [ID]: { _id: ID, message_count: 0 } }, messages: {} } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={0} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(body("[data-switch-confirm]")).not.toBeNull();
    // Kept on another device while the review was open, then made temporary again there.
    await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: { ...active, phase: "kept", rev: 3 } } } as any); });
    expect(body("[data-switch-confirm]")).toBeNull();
    await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: { ...active, rev: 4 } } } as any); });
    await tick();
    expect(body("[data-switch-confirm]")).toBeNull();
    expect(m.q("[data-temporary-pill]")).not.toBeNull();
    await m.unmount();
  });

  test("a message that arrives behind the open review is not seen: the press names the messages of the moment it opened", async () => {
    useInboxStore.setState({
      temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } },
      sessions: { [ID]: { _id: ID, message_count: 2, updated_at: Date.now() } }, conversations: { [ID]: { _id: ID, message_count: 2 } },
      messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "first" }, { _id: "m2", timestamp: 2, content: "second" }] },
    } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={2} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    useInboxStore.setState({
      sessions: { [ID]: { _id: ID, message_count: 3, updated_at: Date.now() } }, conversations: { [ID]: { _id: ID, message_count: 3 } },
      messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "first" }, { _id: "m2", timestamp: 2, content: "second" }, { _id: "m3", timestamp: 3, content: "arrived behind the dialog" }] },
    } as any);
    await act(async () => body("[data-switch-confirm]")!.click());
    await tick();
    expect(presses.at(-1)).toMatchObject({ messages: 2, tail: tailSignature([{ _id: "m1", timestamp: 1, content: "first" }, { _id: "m2", timestamp: 2, content: "second" }]) });
    await m.unmount();
  });

  test("the review names the agent only for a session whose agent is running now", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    const review = async (agentRunning: boolean) => {
      const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} agentRunning={agentRunning} />);
      await open(m.q("[data-temporary-pill]")!);
      await act(async () => item("Delete now")!.click());
      await tick();
      const text = body("[data-switch-review]")!.textContent!;
      await act(async () => body("[data-switch-cancel]")!.click());
      await m.unmount();
      return text;
    };
    expect(await review(false)).not.toContain("Must be stopped");
    expect(await review(true)).toContain("Must be stopped");
  });

  test("the review counts messages in the singular and says Messages deleted, not rows", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    const review = async (messages: number, title = "One-off") => {
      const m = await mount(<TemporaryPill conversationId={ID} title={title} messages={messages} />);
      await open(m.q("[data-temporary-pill]")!);
      await act(async () => item("Delete now")!.click());
      await tick();
      const text = body("[data-switch-review]")!.textContent!;
      const label = body("[data-switch-figures]")!.textContent!;
      await act(async () => body("[data-switch-cancel]")!.click());
      await m.unmount();
      return { text, label };
    };
    const one = await review(1);
    expect(one.label).toContain("1");
    expect(one.label).toContain("message");
    expect(one.label).not.toContain("messages");
    expect(one.text).toContain("Messages deleted");
    expect(one.text).not.toContain("Rows deleted");
    expect((await review(4)).label).toContain("messages");
    expect((await review(2, "")).text).toContain("This session");
  });

  test("Delete now moves the conversation on screen away", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } }, currentSessionId: null } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    await act(async () => body("[data-switch-confirm]")!.click());
    await tick();
    expect(st().currentSessionId).not.toBe(ID);
    await m.unmount();
  });

  test("an expired session's marker is not drawn in the header: it is hidden everywhere", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "expired", created_at: 1, delete_at: Date.now() + HOUR } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    expect(m.container.innerHTML).toBe("");
    await m.unmount();
  });
});

describe("a kept session's row is only the stamp of its Keep", () => {
  const ME = "user-me";
  const labels = async () => {
    useInboxStore.setState({ currentUser: { _id: ME } } as any);
    const m = await mount(<DropdownMenu open><DropdownMenuTrigger>menu</DropdownMenuTrigger><DropdownMenuContent><SessionLifecycleItems id={ID} session={{ user_id: ME }} /></DropdownMenuContent></DropdownMenu>);
    const out = [...document.body.querySelectorAll('[role="menuitem"]')].map((n) => n.textContent);
    await m.unmount();
    return out;
  };
  const kept = { _id: ID, conversation_id: ID, phase: "kept", created_at: 1, rev: 3 };

  test("the session menu offers Make temporary again on a kept session, Keep on an active one, and neither mark on an expired one", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: kept } } as any);
    expect(await labels()).toContain("Make temporary");
    expect(await labels()).not.toContain("Keep this session");
    useInboxStore.setState({ temporarySessions: { [ID]: { ...kept, phase: "active" } } } as any);
    expect(await labels()).toContain("Keep this session");
    expect(await labels()).not.toContain("Make temporary");
    useInboxStore.setState({ temporarySessions: { [ID]: { ...kept, phase: "expired" } } } as any);
    expect(await labels()).not.toContain("Make temporary");
    useInboxStore.setState({ temporarySessions: {} } as any);
    expect(await labels()).toContain("Make temporary");
  });

  test("it has no marker, no clock and no notice", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: kept } } as any);
    let seen: unknown = "unset";
    const Probe = () => { seen = useTemporaryMark(ID); return null; };
    const m = await mount(<Probe />);
    expect(seen).toBeNull();
    useInboxStore.setState({ temporarySessions: { [ID]: { ...kept, phase: "active" } } } as any);
    await tick();
    expect(seen).toMatchObject({ row: { phase: "active" } });
    await m.unmount();
    const pill = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    useInboxStore.setState({ temporarySessions: { [ID]: kept } } as any);
    await tick();
    expect(pill.container.innerHTML).toBe("");
    await pill.unmount();
  });
});

describe("the rules before anything is drawn", () => {
  test("Make temporary is offered on the person's own private session only", () => {
    expect(offersMakeTemporary(ID, false, true, {})).toBe(true);
    expect(offersMakeTemporary(ID, false, true, { is_private: true, team_visibility: "private", team_id: "t1" })).toBe(true);
    expect(offersMakeTemporary(ID, false, true, { is_private: false, team_id: "t1" })).toBe(false);
    expect(offersMakeTemporary(ID, false, true, { is_private: true, team_visibility: "summary", team_id: "t1" })).toBe(false);
    expect(offersMakeTemporary(ID, false, true, { team_visibility: "full" })).toBe(false);
    expect(offersMakeTemporary(ID, true, true, {})).toBe(false);
    expect(offersMakeTemporary(ID, false, false, {})).toBe(false);
    expect(offersMakeTemporary("stub", false, true, {})).toBe(false);
    expect(offersMakeTemporary(ID, false, true, { is_subagent: true })).toBe(false);
  });

  test("the review says the agent must be stopped only for one running on the person's machine, never for a hosted one", () => {
    expect(agentMustStop("claude_code", true)).toBe(true);
    expect(agentMustStop("claude_code", false)).toBe(false);
    expect(agentMustStop("codecast", true)).toBe(false);
  });
});

describe("the notice", () => {
  test("a session that turned ordinary on its own says why, once, until dismissed", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "permanent", created_at: 1, permanent_reason: "task" } } } as any);
    const m = await mount(<TemporaryNotice conversationId={ID} />);
    expect(m.q("[data-temporary-notice]")!.textContent).toContain("Kept: it created a task, so it no longer expires.");
    await act(async () => m.q('[aria-label="Dismiss"]')!.click());
    await tick();
    expect(calls).toEqual([{ action: "dismissTemporaryNotice", args: [ID] }]);
    expect(m.q("[data-temporary-notice]")).toBeNull();
    await m.unmount();
  });

  test("a session the person kept on another device says so in words of its own", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "permanent", created_at: 1, permanent_reason: "kept" } } } as any);
    const m = await mount(<TemporaryNotice conversationId={ID} />);
    expect(m.q("[data-temporary-notice]")!.textContent).toContain("Kept: you chose to keep it, so it no longer expires.");
    expect(m.q("[data-temporary-notice]")!.textContent).not.toContain("something outside it");
    await m.unmount();
  });

  test("an active or ordinary session has no notice", async () => {
    const m = await mount(<TemporaryNotice conversationId={ID} />);
    expect(m.container.innerHTML).toBe("");
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: 1 } } } as any);
    await tick();
    expect(m.container.innerHTML).toBe("");
    await m.unmount();
  });
});

describe("the composer's switch", () => {
  const STUB = "stubnewsession";
  test("off by default, a press turns it on for that stub only, and a created session has no switch", async () => {
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB } } } as any);
    const m = await mount(<NewSessionTemporarySwitch conversation={{ _id: STUB } as any} />);
    const sw = () => m.q('[role="switch"]')!;
    expect(sw().getAttribute("aria-checked")).toBe("false");
    await act(async () => sw().click());
    expect(sw().getAttribute("aria-checked")).toBe("true");
    expect((st().sessions[STUB] as any)._temporary).toBe(true);
    await act(async () => sw().click());
    expect((st().sessions[STUB] as any)._temporary).toBe(false);
    await m.unmount();
    const created = await mount(<NewSessionTemporarySwitch conversation={{ _id: ID } as any} />);
    expect(created.container.innerHTML).toBe("");
    await created.unmount();
  });
});

describe("Settings › Temporary sessions", () => {
  test("the idle limit shows the person's own value and writes the pick", async () => {
    const m = await mount(<TemporarySessionsSection />);
    const select = m.q('select[aria-label="Expire after idle for"]') as HTMLSelectElement;
    expect(select.value).toBe(String(HOUR));
    expect([...select.options].map((o) => o.textContent)).toEqual(["15 minutes", "1 hour", "4 hours", "1 day", "7 days"]);
    await act(async () => { select.value = String(4 * HOUR); select.dispatchEvent(new w.Event("change", { bubbles: true })); });
    await tick();
    expect(calls).toEqual([{ action: "setTemporaryIdle", args: [4 * HOUR] }]);
    expect(st().temporarySettings!.idle_ms).toBe(4 * HOUR);
    await m.unmount();
  });

  test("Recently expired lists sessions inside their day with how long is left, and Keep brings one back", async () => {
    const m0 = await mount(<TemporarySessionsSection />);
    expect(m0.container.textContent).not.toContain("Recently expired");
    await m0.unmount();
    useInboxStore.setState({ temporarySessions: {
      [ID]: { _id: ID, conversation_id: ID, phase: "expired", created_at: 1, expired_at: 2, delete_at: Date.now() + 3 * HOUR + 60_000, title: "Trip ideas" },
      other: { _id: "other", conversation_id: "other", phase: "active", created_at: 1 },
    } } as any);
    const m = await mount(<TemporarySessionsSection />);
    expect(m.container.textContent).toContain("Recently expired");
    expect(m.container.textContent).toContain("Trip ideas");
    expect(m.container.textContent).toContain("Deleted in 3 hours");
    expect(m.container.textContent).not.toContain("other");
    const keep = [...m.container.querySelectorAll("button")].find((b) => b.textContent === "Keep")!;
    await act(async () => keep.click());
    await tick();
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
    expect(st().temporarySessions[ID]).toBeUndefined();
    await m.unmount();
  });
});
