// A temporary session's controls on web: the header marker with Keep and Delete now (through the shared review), the one-line notice
// with its dismiss, the composer's Temporary switch, and the Settings section with the idle limit and Recently expired.
// Run: cd packages/web && bun test --isolate components/temporary/temporary.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { toast } from "sonner";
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

const { forgetPresses, releaseGoingAway } = await import("../../store/temporaryDelete");
const { useInboxStore } = await import("../../store/inboxStore");
const { registerTailRefetcher } = await import("../../store/temporarySlice");
const { declareViewNav } = await import("../../store/viewNav");
const { registerReviewWindow } = await import("../../store/temporaryReview");
const { TemporaryPill } = await import("./TemporaryPill");
const { TemporaryNotice } = await import("./TemporaryNotice");
const { NewSessionTemporarySwitch } = await import("./NewSessionTemporarySwitch");
const { TemporarySessionsSection } = await import("../settings/TemporarySessionsSection");
const { agentMustStop, offersMakeTemporary } = await import("./temporaryRules");
const { createRoot } = await import("react-dom/client");
const { SessionLifecycleItems } = await import("../menus/SessionLifecycleItems");
const { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } = await import("../ui/dropdown-menu");
const { useTemporaryMark, useTemporaryComposerWords } = await import("../../hooks/useTemporarySessions");
const { readFileSync } = await import("node:fs");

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

/** The hook's side of Delete now's review: a read of the end of the session as the store holds it (what the window shows is the page, so
 *  nothing is unseen), with the values the server would name for it. */
const showing = (id: string) => registerReviewWindow(id, {
  read: async () => {
    const rows = (st().messages[id] ?? []) as any[];
    return { page: rows, has_more_above: false, message_count: (st().conversations[id] as any)?.message_count ?? rows.length, transcript_revision: 0, tail_signature: `${rows.length}.sig` };
  },
  shown: () => (st().messages[id] ?? []) as any[],
  put: () => {},
});
let unregister: Array<() => void> = [];
beforeEach(() => {
  releaseGoingAway();
  forgetPresses();
  unregister = [showing(ID), showing("jx" + "b".repeat(30))];
  calls = [];
  presses = [];
  useInboxStore.setState({
    temporarySessions: {}, temporarySettings: { idle_ms: HOUR, default_idle_ms: HOUR }, pending: {},
    sessions: { [ID]: { _id: ID, updated_at: Date.now() - 10 * 60_000 } }, conversations: { [ID]: { _id: ID } },
    clientState: { ui: { locale: "en" } },
  } as any);
  st()._setDispatch(async (action: string, args: any[], _patches: any, result: any) => { calls.push({ action, args }); presses.push(result?.press); return null; }, { owner });
});
afterEach(() => { st()._clearDispatch(owner); for (const off of unregister) off(); });

async function mount(el: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(el));
  const q = (sel: string) => container.querySelector(sel) as HTMLElement | null;
  return { container, q, rerender: (next: any) => root.render(next), unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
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
    // Last active ten and a half minutes ago: 49 and a half minutes left, which reads 49 whatever the milliseconds a run takes.
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 20 * 60_000 } }, sessions: { [ID]: { _id: ID, updated_at: Date.now() - 10 * 60_000 - 30_000 } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    expect(m.q("[data-temporary-pill]")!.textContent).toBe("49 min left");
    expect(m.q("[data-temporary-pill]")!.getAttribute("title")).toBe("Expires in 49 minutes, deleted a day later");
    await m.unmount();
  });

  // The time left is the one thing in the header the person cannot scroll to: it is short, and it neither wraps nor shrinks.
  test("its text is short and the pill neither wraps nor shrinks", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 20 * 60_000 } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    const pill = m.q("[data-temporary-pill]")!;
    expect(pill.className).toContain("flex-shrink-0");
    expect(pill.className).not.toContain("truncate");
    expect(pill.querySelector("span")!.className).toContain("whitespace-nowrap");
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

  test("rows the window did not show are put on screen and no dialog opens; the next press reads again and opens it", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } }, conversations: { [ID]: { _id: ID, message_count: 2 } }, messages: { [ID]: [{ _id: "m1", timestamp: 1, content: "first" }] } } as any);
    const server = [{ _id: "m1", timestamp: 1, content: "first" }, { _id: "m2", timestamp: 2, content: "second" }];
    let reads = 0;
    unregister.push(registerReviewWindow(ID, {
      read: async () => { reads++; return { page: server, has_more_above: false, message_count: 2, transcript_revision: 0, tail_signature: "2.sig" } as any; },
      shown: () => (st().messages[ID] ?? []) as any[],
      put: (r) => { useInboxStore.setState({ messages: { [ID]: r.page } } as any); },
    }));
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={2} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(body("[data-switch-review]")).toBeNull();
    expect(calls).toEqual([]);
    expect(reads).toBe(1);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(reads).toBe(2);
    expect(body("[data-switch-review]")).not.toBeNull();
    await act(async () => body("[data-switch-confirm]")!.click());
    await tick();
    expect(presses.at(-1)).toMatchObject({ messages: 2, transcript: 0, tail: "2.sig" });
    await m.unmount();
  });

  test("no answer from the server: no dialog opens and nothing is written", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    unregister.push(registerReviewWindow(ID, { read: async () => { throw new Error("offline"); }, shown: () => [], put: () => {} }));
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={2} />);
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    expect(body("[data-switch-review]")).toBeNull();
    expect(calls).toEqual([]);
    expect(st().temporarySessions[ID].phase).toBe("active");
    await m.unmount();
  });

  test("closing the review without confirming lets go of the values it took, so a later press names what the window holds then", async () => {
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

  test("a message that arrives behind the open review is not seen: the press names the read the review made when it opened", async () => {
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
    expect(presses.at(-1)).toMatchObject({ messages: 2, transcript: 0, tail: "2.sig" });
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

  // The review names every fact whole: its key column is a few characters wide and cuts what is longer ("Messages dele…").
  test("every fact's key in the review fits the key column", async () => {
    const { deleteTemporaryLedger } = await import("../consequential/temporaryLedgers");
    const { tActive } = await import("@codecast/shared/i18n");
    for (const agentRunning of [false, true]) {
      for (const r of deleteTemporaryLedger(tActive, { title: "t", messages: 3, agentRunning }).rows) expect(r.k.length).toBeLessThanOrEqual(12);
    }
  });

  // A session whose agent runs on the person's machine is always refused, so the confirm is off and says why in few words. It lifts
  // by itself when the agent stops while the dialog is open, with no new press. The server's own check stays the authority.
  test("Delete now is disabled while the agent runs, says why, and lifts when the agent stops with the dialog open", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    const root = (running: boolean) => <TemporaryPill conversationId={ID} title="One-off" messages={4} agentRunning={running} />;
    const m = await mount(root(true));
    await open(m.q("[data-temporary-pill]")!);
    await act(async () => item("Delete now")!.click());
    await tick();
    const confirm = () => body("[data-switch-confirm]") as HTMLButtonElement;
    expect(confirm().disabled).toBe(true);
    expect(confirm().textContent).toBe("Stop the agent first");
    await act(async () => confirm().click());
    expect(calls).toEqual([]);
    // The agent stops while the dialog is open: the same dialog, the same button, now available.
    await act(async () => { m.rerender(root(false)); });
    expect(body("[data-switch-review]")).not.toBeNull();
    expect(confirm().disabled).toBe(false);
    expect(confirm().textContent).toStartWith("Delete now");
    await act(async () => confirm().click());
    await tick();
    expect(calls).toEqual([{ action: "deleteTemporaryNow", args: [ID] }]);
    await m.unmount();
  });

  test("the review counts messages in the singular and says what is deleted, not rows", async () => {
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
    expect(one.text).toContain("Messages, in 24 hours");
    expect(one.text).not.toContain("Rows deleted");
    expect((await review(4)).label).toContain("messages");
    expect((await review(2, "")).text).toContain("This session");
  });

  test("Delete now moves the conversation on screen away once the server accepted it", async () => {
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

  // The delete runs on the session that is open and the view stays there until the server answers (as on the phone), so a refusal is
  // read over the session it is about, the open conversation's tail is read again, and a second press goes through.
  describe("Delete now waits for the server on the session that is open", () => {
    const OTHER = "k17otherconversationid0000000";
    const toasts: Array<{ text: string; description?: string }> = [];
    let answers: Array<(v: unknown) => void>;
    let refetched: number;
    let unregister: () => void;
    let realError: typeof toast.error;
    let realSuccess: typeof toast.success;
    const said: Array<{ text: string; description?: string; action?: { label: string; onClick: () => void } }> = [];
    const view = (id: string | null) => { declareViewNav("gesture"); useInboxStore.setState({ currentSessionId: id } as any); };
    beforeEach(async () => {
      const { makeAppDispatch } = await import("../../lib/hostedKick");
      const appDispatch = (call: any) => makeAppDispatch(call, async () => {});
      toasts.length = 0; said.length = 0; answers = []; refetched = 0;
      realError = toast.error;
      realSuccess = toast.success;
      (toast as any).success = (text: string, opts?: { description?: string; action?: { label: string; onClick: () => void } }) => { said.push({ text, description: opts?.description, action: opts?.action }); return "id"; };
      (toast as any).error = (text: string, opts?: { description?: string }) => { toasts.push({ text, description: opts?.description }); return "id"; };
      unregister = registerTailRefetcher(ID, () => { refetched += 1; });
      const rows = (id: string, title: string) => ({ _id: id, session_id: id, title, agent_type: "claude_code", updated_at: Date.now() - 60_000, message_count: 4, is_idle: true });
      useInboxStore.setState({
        // Marked half a minute ago and idle since, so the clock reads 59 minutes whatever the milliseconds a run takes.
        temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 30_000 } },
        sessions: { [ID]: rows(ID, "Rename photos"), [OTHER]: rows(OTHER, "Elsewhere") }, conversations: { [ID]: { _id: ID }, [OTHER]: { _id: OTHER } },
      } as any);
      st()._clearDispatch(owner);
      st()._setDispatch(appDispatch((args) => { calls.push({ action: args.action, args: args.args }); return new Promise((r) => { answers.push(r); }); }), { owner });
    });
    afterEach(() => { (toast as any).error = realError; (toast as any).success = realSuccess; unregister(); view(null); });
    const confirmDelete = async (m: Awaited<ReturnType<typeof mount>>) => {
      await open(m.q("[data-temporary-pill]")!);
      await act(async () => item("Delete now")!.click());
      await tick();
      await act(async () => body("[data-switch-confirm]")!.click());
      await tick();
    };
    const answer = async (v: unknown) => { await act(async () => { answers.shift()!(v); await new Promise((r) => setTimeout(r, 20)); }); };

    test("stays on the session while it waits, shows the delete running and cannot be pressed twice", async () => {
      view(ID);
      // What the message box and a second marker read while the press waits: the one record of it in the store, not the pill's own state.
      let words: string | null | undefined; let marked: boolean | undefined;
      const Probe = () => { words = useTemporaryComposerWords(ID); marked = useTemporaryMark(ID)?.deleting; return null; };
      const m = await mount(<><TemporaryPill conversationId={ID} title="Rename photos" messages={4} /><Probe /></>);
      expect(words).toBeNull();
      expect(marked).toBe(false);
      await confirmDelete(m);
      expect(st().currentSessionId).toBe(ID);
      const pill = m.q("[data-temporary-pill]") as HTMLButtonElement;
      expect(pill.textContent).toBe("Deleting…");
      expect(pill.disabled).toBe(true);
      // The paint has already marked the row expired, whose box offers to bring it back: not while it is being deleted.
      expect(st().temporarySessions[ID].phase).toBe("expired");
      expect(marked).toBe(true);
      expect(words).toBeNull();
      await act(async () => pill.click());
      expect(calls.filter((c) => c.action === "deleteTemporaryNow")).toHaveLength(1);
      await answer({ status: "expired" });
      expect(marked).toBe(false);
      expect(st().currentSessionId).not.toBe(ID);
      // The answer comes before the view has gone: the expired session's box does not offer to bring it back in that moment either.
      expect(st().temporarySessions[ID].phase).toBe("expired");
      expect(words).toBeNull();
      // The view moved on, so a delete that went through says so, names the session and where it can be brought back from, and Undo is a Keep.
      expect(said.map((x) => ({ text: x.text, description: x.description, action: x.action?.label }))).toEqual([{ text: "Deleted: Rename photos", description: "It stays in Recently expired for a day. Undo keeps it.", action: "Undo" }]);
      calls.length = 0;
      await act(async () => { said[0].action!.onClick(); await new Promise((r) => setTimeout(r, 20)); });
      expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
      await m.unmount();
    });

    test("a refusal is read over the same session, the tail is read again and a second Delete now goes through", async () => {
      view(ID);
      const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
      await confirmDelete(m);
      await answer({ status: "revived" });
      expect(st().currentSessionId).toBe(ID);
      expect(toasts).toEqual([{ text: "Not deleted: Rename photos", description: "A new message came in, so this session was not deleted" }]);
      expect(refetched).toBe(1);
      expect(said).toEqual([]);
      expect(st().temporarySessions[ID].phase).toBe("active");
      const pill = m.q("[data-temporary-pill]") as HTMLButtonElement;
      expect(pill.disabled).toBe(false);
      expect(pill.textContent).toBe("59 min left");
      // The next update of the temporary list arrives (through the dispatch the app builds, which every refusal went through): the
      // countdown and Keep are still there.
      st().syncTable("temporarySessions", [{ _id: ID, conversation_id: ID, phase: "active", created_at: st().temporarySessions[ID].created_at, rev: 2 }] as any);
      await tick();
      expect((m.q("[data-temporary-pill]") as HTMLButtonElement).textContent).toBe("59 min left");
      await open(m.q("[data-temporary-pill]")!);
      expect(item("Keep")).toBeTruthy();
      await act(async () => { document.body.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      await confirmDelete(m);
      await answer({ status: "expired" });
      expect(calls.filter((c) => c.action === "deleteTemporaryNow")).toHaveLength(2);
      expect(st().currentSessionId).not.toBe(ID);
      await m.unmount();
    });

    // An answer that is neither a refusal that throws nor an acceptance (the session turned permanent: a task points at it) leaves the
    // view where it is: nothing was deleted.
    test("a session that turned permanent is not left", async () => {
      view(ID);
      const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
      await confirmDelete(m);
      await answer({ status: "permanent", reason: "task" });
      expect(st().currentSessionId).toBe(ID);
      await m.unmount();
    });

    test("a person who walked to another session meanwhile is not moved, and the refusal names the session it is about", async () => {
      view(ID);
      const m = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
      await confirmDelete(m);
      view(OTHER);
      await m.unmount();
      await answer({ status: "busy" });
      expect(st().currentSessionId).toBe(OTHER);
      expect(toasts).toEqual([{ text: "Not deleted: Rename photos", description: "This session's agent is still running, so it cannot be deleted yet" }]);
      // An accepted one does not move them either.
      const again = await mount(<TemporaryPill conversationId={ID} title="Rename photos" messages={4} />);
      await confirmDelete(again);
      await answer({ status: "expired" });
      expect(st().currentSessionId).toBe(OTHER);
      await again.unmount();
    });
  });

  // The moment of expiry with the session on screen: the feed turns the row, and the same pill, already mounted, says when it goes.
  test("a session that expires while it is open changes its pill in place and offers Keep", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() - 30_000 } } } as any);
    let words: string | null = "unset";
    const Both = () => { words = useTemporaryComposerWords(ID); return <TemporaryPill conversationId={ID} title="One-off" messages={4} />; };
    const m = await mount(<Both />);
    const pill = () => m.q("[data-temporary-pill]")!;
    expect(pill().textContent).toBe("59 min left");
    expect(words).toBeNull();
    const at = Date.now();
    await act(async () => { st().syncTable("temporarySessions", [{ _id: ID, conversation_id: ID, phase: "expired", created_at: Date.now() - 30_000, expired_at: at, delete_at: at + 24 * HOUR - 30_000 }] as any); });
    // The store hands a synced push to its readers a moment later: wait for the pill to show it, as long as that takes.
    for (let i = 0; i < 400 && pill().getAttribute("data-temporary-phase") !== "expired"; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(pill().getAttribute("data-temporary-phase")).toBe("expired");
    expect(pill().textContent).toBe("Deleted in 23 hr");
    expect(words).toBe("Sending brings it back, still temporary");
    await open(pill());
    expect([...document.body.querySelectorAll('[role="menuitem"]')].map((n) => n.textContent)).toEqual(["Keep"]);
    await m.unmount();
  });

  // An open session that expired looks like a kept one unless it says when it goes: the marker stays, red, with the day's
  // countdown, and its menu offers Keep alone (Delete now has nothing left to delete).
  test("an expired session still open says when it will be deleted, and its menu offers Keep alone", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "expired", created_at: 1, delete_at: Date.now() + 23 * HOUR + 5 * 60_000 } } } as any);
    const m = await mount(<TemporaryPill conversationId={ID} title="One-off" messages={4} />);
    const pill = m.q("[data-temporary-pill]")!;
    expect(pill.textContent).toBe("Deleted in 23 hr");
    expect(pill.getAttribute("data-temporary-phase")).toBe("expired");
    expect(pill.getAttribute("title")).toBe("Deleted in 23 hours");
    await open(pill);
    expect([...document.body.querySelectorAll('[role="menuitem"]')].map((n) => n.textContent)).toEqual(["Keep"]);
    await act(async () => item("Keep")!.click());
    await tick();
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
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

  test("the session menu offers the delete words again on a kept session, Keep on an active or an expired one, and no Make temporary on those", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: kept } } as any);
    expect(await labels()).toContain("Delete after 1 hour idle");
    expect(await labels()).not.toContain("Keep this session");
    useInboxStore.setState({ temporarySessions: { [ID]: { ...kept, phase: "active" } } } as any);
    expect(await labels()).toContain("Keep this session");
    expect(await labels()).not.toContain("Delete after 1 hour idle");
    useInboxStore.setState({ temporarySessions: { [ID]: { ...kept, phase: "expired" } } } as any);
    expect(await labels()).toContain("Keep this session");
    expect(await labels()).not.toContain("Delete after 1 hour idle");
    useInboxStore.setState({ temporarySessions: {} } as any);
    expect(await labels()).toContain("Delete after 1 hour idle");
  });

  // Nothing on a menu row says "Make temporary" or "temporary" alone: it says what happens, from the person's own limit.
  test("the row names the person's own idle limit, in the singular and plural, and none before it has loaded", async () => {
    const words = async (idle_ms: number | undefined) => {
      useInboxStore.setState({ temporarySettings: idle_ms === undefined ? null : { idle_ms, default_idle_ms: HOUR } } as any);
      return (await labels()).find((l) => l?.startsWith("Delete after"));
    };
    expect(await words(undefined)).toBe("Delete after sitting idle");
    expect(await words(15 * 60_000)).toBe("Delete after 15 minutes idle");
    expect(await words(HOUR)).toBe("Delete after 1 hour idle");
    expect(await words(4 * HOUR)).toBe("Delete after 4 hours idle");
    expect(await words(24 * HOUR)).toBe("Delete after 1 day idle");
    expect(await words(7 * 24 * HOUR)).toBe("Delete after 7 days idle");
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

// The composer of an open session that expired must not read as the composer of a kept one: sending into it brings it back, as the
// server does (it revives an expired session on a newer message), and it is still temporary.
describe("the composer's words in a session that expired and is not yet deleted", () => {
  const wordsOf = async (id: string | undefined) => {
    let seen: string | null = "unset";
    const Probe = () => { seen = useTemporaryComposerWords(id); return null; };
    const m = await mount(<Probe />);
    await m.unmount();
    return seen;
  };
  test("an expired session says what sending does, and no other session says anything", async () => {
    expect(await wordsOf(ID)).toBeNull();
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "active", created_at: Date.now() } } } as any);
    expect(await wordsOf(ID)).toBeNull();
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "kept", created_at: 1, rev: 3 } } } as any);
    expect(await wordsOf(ID)).toBeNull();
    useInboxStore.setState({ temporarySessions: { [ID]: { _id: ID, conversation_id: ID, phase: "expired", created_at: 1, delete_at: Date.now() + HOUR } } } as any);
    expect(await wordsOf(ID)).toBe("Sending brings it back, still temporary");
    expect(await wordsOf(undefined)).toBeNull();
  });
  test("the conversation view hands them to its composer after the new-session words", () => {
    const src = readFileSync(new URL("../ConversationView.tsx", import.meta.url), "utf8");
    expect(src).toContain("composerPlaceholder={newSessionPlaceholder ?? expiredTemporaryWords ?? composerPlaceholder}");
    expect(src).toContain("useTemporaryComposerWords(conversation?._id)");
  });
});

describe("the composer's switch", () => {
  const STUB = "stubnewsession";
  test("off by default, a press turns it on for that stub only, and a created session has no switch", async () => {
    useInboxStore.setState({ sessions: { [STUB]: { _id: STUB } } } as any);
    const m = await mount(<NewSessionTemporarySwitch conversation={{ _id: STUB } as any} />);
    const sw = () => m.q('[role="switch"]')!;
    expect(sw().getAttribute("aria-checked")).toBe("false");
    // It says what happens, from the person's own limit, and follows a change of it.
    expect(m.container.textContent).toBe("Delete after 1 hour idle");
    await act(async () => { useInboxStore.setState({ temporarySettings: { idle_ms: 4 * HOUR, default_idle_ms: HOUR } } as any); });
    expect(m.container.textContent).toBe("Delete after 4 hours idle");
    expect(m.q("[title]")?.getAttribute("title") ?? "").not.toContain("deleted");
    await act(async () => { useInboxStore.setState({ temporarySettings: { idle_ms: HOUR, default_idle_ms: HOUR } } as any); });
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

  // The limit is one setting read live, so a shorter one pulls every running countdown nearer. One with 11 minutes left went to under a
  // minute, without a word. The person is asked first, with the count, and nothing is written until the confirm.
  test("a shorter limit that would expire running sessions within the hour asks first, and writes only on its confirm", async () => {
    const now = Date.now();
    useInboxStore.setState({
      temporarySessions: { run1: { _id: "run1", conversation_id: "run1", phase: "active", created_at: now - 2 * HOUR }, run2: { _id: "run2", conversation_id: "run2", phase: "active", created_at: now - 2 * HOUR } },
      sessions: { run1: { _id: "run1", updated_at: now - 49 * 60_000 }, run2: { _id: "run2", updated_at: now - 5 * 60_000 } },
    } as any);
    const m = await mount(<TemporarySessionsSection />);
    const select = m.q('select[aria-label="Expire after idle for"]') as HTMLSelectElement;
    await act(async () => { select.value = String(15 * 60_000); select.dispatchEvent(new w.Event("change", { bubbles: true })); });
    await tick();
    expect(calls).toEqual([]);
    expect(st().temporarySettings!.idle_ms).toBe(HOUR);
    const review = document.body.textContent!;
    expect(review).toContain("session");
    expect(review).toContain("Shorten the limit");
    expect(review).toContain("Keep 1 hour");
    // Keeping the limit writes nothing.
    const keepLimit = [...document.body.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Keep 1 hour"))!;
    await act(async () => keepLimit.click());
    await tick();
    expect(calls).toEqual([]);
    expect(st().temporarySettings!.idle_ms).toBe(HOUR);
    await act(async () => { select.value = String(15 * 60_000); select.dispatchEvent(new w.Event("change", { bubbles: true })); });
    await tick();
    const shorten = [...document.body.querySelectorAll("button")].find((b) => b.textContent!.startsWith("Shorten the limit"))!;
    await act(async () => shorten.click());
    await tick();
    expect(calls).toEqual([{ action: "setTemporaryIdle", args: [15 * 60_000] }]);
    await m.unmount();
  });

  test("a shorter limit that leaves every running session more than the hour writes at once", async () => {
    const now = Date.now();
    useInboxStore.setState({ temporarySettings: { idle_ms: 7 * 24 * HOUR, default_idle_ms: HOUR }, temporarySessions: { run1: { _id: "run1", conversation_id: "run1", phase: "active", created_at: now - 5 * 60_000 } }, sessions: { run1: { _id: "run1", updated_at: now - 60_000 } } } as any);
    const m = await mount(<TemporarySessionsSection />);
    const select = m.q('select[aria-label="Expire after idle for"]') as HTMLSelectElement;
    await act(async () => { select.value = String(24 * HOUR); select.dispatchEvent(new w.Event("change", { bubbles: true })); });
    await tick();
    expect(calls).toEqual([{ action: "setTemporaryIdle", args: [24 * HOUR] }]);
    expect(document.body.textContent).not.toContain("Shorten the limit");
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
