// A temporary session that expired is denied to everyone by the server, its owner included, so a link to it lands on the "isn't
// available" note. The owner's own temporary list holds the row (a feed only the owner gets), so for the owner the note reads what it
// is: expired, when it will be deleted, with Keep. A teammate and a signed out viewer have no such row and read the old note, which
// teaches them nothing about whether the session exists.
// Run: cd packages/web && bun test --isolate components/temporary/unavailable.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://codecast.sh/conversation/x", pretendToBeVisual: true });
const w = dom.window as any;
const restoreGlobals = replaceGlobals({
  window: w, document: w.document, navigator: w.navigator, HTMLElement: w.HTMLElement, HTMLInputElement: w.HTMLInputElement, Element: w.Element, Node: w.Node,
  Event: w.Event, KeyboardEvent: w.KeyboardEvent, MutationObserver: w.MutationObserver, getComputedStyle: w.getComputedStyle.bind(w),
  DocumentFragment: w.DocumentFragment, CustomEvent: w.CustomEvent, NodeFilter: w.NodeFilter,
  sessionStorage: w.sessionStorage, localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
});

const { useInboxStore } = await import("../../store/inboxStore");
const { ConversationUnavailable } = await import("../ConversationUnavailable");
const { forgetKeepNotes } = await import("../../store/keepNotes");
const { createRoot } = await import("react-dom/client");
const { readFileSync } = await import("node:fs");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const ID = "k17temporaryconversationid000000";
const HOUR = 3_600_000;
const st = () => useInboxStore.getState();
const owner = {};
let calls: Array<{ action: string; args: any[] }>;
const OLD_NOTE = "It was deleted, or it belongs to someone who hasn't shared it with you.";
const expiredRow = { _id: ID, conversation_id: ID, phase: "expired", created_at: 1, expired_at: 2, delete_at: Date.now() + 23 * HOUR + 5 * 60_000, title: "Rename photos" };

beforeEach(() => {
  forgetKeepNotes();
  calls = [];
  useInboxStore.setState({ temporarySessions: {}, temporarySettings: { idle_ms: HOUR, default_idle_ms: HOUR }, pending: {}, sessions: {}, conversations: {}, currentUser: { _id: "me", email: "person@example.com" }, clientState: { ui: { locale: "en" } } } as any);
  st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return null; }, { owner });
});
afterEach(() => st()._clearDispatch(owner));

async function mount(el: any) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(el));
  return { container, unmount: async () => { await act(async () => root.unmount()); container.remove(); } };
}

describe("a link to a session that expired", () => {
  test("the owner reads that it expired, when it will be deleted, and can keep it", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const m = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
    const text = m.container.textContent!;
    expect(text).toContain("This session expired");
    expect(text).toContain("Rename photos");
    expect(text).toContain("Deleted in 23 hours");
    expect(text).not.toContain("belongs to someone");
    expect(text).toContain("Back to inbox");
    await act(async () => (m.container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
    await m.unmount();
  });

  // Keep takes the row out of the owner's expired list at once, so the page would fall back to the note for a session nobody can open,
  // until the server answered and the conversation came. It never does: the note the person pressed on says it is keeping.
  test("pressing Keep never says the session is gone: it says it is keeping, before the server answers and after, until the conversation replaces it", async () => {
    let answer!: () => void;
    const gate = new Promise<void>((r) => { answer = r; });
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); await gate; return { phase: "kept", rev: 3 }; }, { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const m = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
    await act(async () => (m.container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
    expect(st().temporarySessions[ID]).toBeUndefined();
    expect(m.container.textContent).toContain("Keeping this session");
    expect(m.container.textContent).toContain("Rename photos");
    expect(m.container.textContent).not.toContain("isn't available");
    expect((m.container.querySelector("[data-conversation-expired-keep]") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { answer(); await new Promise((r) => setTimeout(r, 30)); });
    expect(m.container.textContent).toContain("Keeping this session");
    expect(m.container.textContent).not.toContain("isn't available");
    expect(calls).toEqual([{ action: "keepTemporary", args: [ID] }]);
    await m.unmount();
  });

  // A Keep that could not be sent is queued, not answered: the note holds past the time a sent Keep gets, and when the answer is a
  // refusal (the session comes back in the owner's list) it is the expired note again, and says the session was not kept.
  test("a Keep that is queued keeps saying so until it is answered, and a refusal says it was not kept", async () => {
    const { DispatchHeldError } = await import("@platform/engine");
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); throw new DispatchHeldError(action); }, { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const m = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
    await act(async () => (m.container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(m.container.textContent).toContain("Keeping this session");
    expect(m.container.textContent).not.toContain("isn't available");
    // The server refused it later: the row is back in the list.
    await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any); });
    expect(m.container.textContent).toContain("This session expired");
    expect(m.container.textContent).toContain("Not kept");
    expect((m.container.querySelector("[data-conversation-expired-keep]") as HTMLButtonElement).disabled).toBe(false);
    await m.unmount();
  });

  // The person leaves the page while the Keep waits for a connection and comes back: the row is out of the owner's list (the Keep took
  // it), and the page would read "This conversation isn't available" for a session whose Keep is still on its way.
  test("a Keep still queued when the person leaves the page and comes back says it is keeping, not that the conversation is gone", async () => {
    const { DispatchHeldError } = await import("@platform/engine");
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); throw new DispatchHeldError(action); }, { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const first = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
    await act(async () => (first.container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(first.container.textContent).toContain("Keeping this session");
    await first.unmount();
    const back = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
    expect(back.container.textContent).toContain("Keeping this session");
    expect(back.container.textContent).toContain("Rename photos");
    expect(back.container.textContent).not.toContain("isn't available");
    expect((back.container.querySelector("[data-conversation-expired-keep]") as HTMLButtonElement).disabled).toBe(true);
    // The server refused it: the row is back in the list, and the page that was come back to says so.
    await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any); });
    expect(back.container.textContent).toContain("Not kept");
    await back.unmount();
    // A refusal is told on the view it came back to, and forgotten when that view goes.
    const other = await mount(<ConversationUnavailable id={ID} />);
    expect(other.container.textContent).not.toContain("Not kept");
    await other.unmount();
  });

  // A connection that drops while the Keep is on its way leaves it in the queue too: it is sent again, so the note holds.
  test("a Keep whose connection dropped keeps saying so, and one the server refused for good does not", async () => {
    for (const [error, holds] of [[new Error("Failed to fetch"), true], [Object.assign(new Error("[CONVEX M(dispatch)] Uncaught ConvexError: Not yours"), { name: "ConvexError", data: "Not yours" }), false]] as const) {
      forgetKeepNotes();
      st()._setDispatch(async () => { throw error; }, { owner });
      useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
      const m = await mount(<ConversationUnavailable id={ID} actionLabel="Back to inbox" onAction={() => {}} />);
      await act(async () => (m.container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
      await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
      expect(m.container.textContent!.includes("Keeping this session")).toBe(holds);
      expect(m.container.textContent).toContain(holds ? "Keeping…" : "This session expired");
      await m.unmount();
    }
  });

  // The day of grace ends while the Keep waits, and the server deletes the session: the list without it comes first, so no row ever
  // comes back to say the Keep was refused. The refusal itself does.
  const refusal = () => Object.assign(new Error("[CONVEX M(dispatch)] Uncaught ConvexError: Session not found"), { name: "ConvexError", data: "Session not found" });
  const keepButton = (m: { container: HTMLElement }) => m.container.querySelector("[data-conversation-expired-keep]") as HTMLButtonElement;
  test("a Keep refused after the list came without the session says it was not kept, not that it is keeping for as long as the page lives", async () => {
    let refuse!: () => void;
    st()._setDispatch(() => new Promise((_, no) => { refuse = () => no(refusal()); }), { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const m = await mount(<ConversationUnavailable id={ID} />);
    await act(async () => keepButton(m).click());
    await act(async () => { st().syncTable("temporarySessions", []); });
    expect(m.container.textContent).toContain("Keeping this session");
    await act(async () => { refuse(); await new Promise((r) => setTimeout(r, 30)); });
    await act(async () => { st().syncTable("temporarySessions", []); });
    expect(m.container.textContent).not.toContain("Keeping");
    expect(m.container.textContent).toContain("Not kept");
    expect(keepButton(m).disabled).toBe(false);
    await m.unmount();
    const back = await mount(<ConversationUnavailable id={ID} />);
    expect(back.container.textContent).toContain(OLD_NOTE);
    await back.unmount();
  });

  // The same through the store's own queue: nothing could send the Keep, so it was parked and its promise settled, and the refusal comes
  // when the queue sends it again. Only the store's failure handler hears that one.
  test("a Keep that waited in the queue and is refused when it is sent again says so, on the page and on a visit after it", async () => {
    const { applyDispatchFailure } = await import("../../lib/dispatchBinding");
    const queued = new Map<string, any>();
    st()._setOutbox(async (e: any) => { queued.set(e.id, e); }, async (id: string) => { queued.delete(id); }, async () => [...queued.values()]);
    st()._setDispatchError(applyDispatchFailure);
    const quiet = console.error; console.error = () => {};
    try {
      for (const away of [false, true]) {
        forgetKeepNotes();
        st()._clearDispatch(owner);
        await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any); });
        const m = await mount(<ConversationUnavailable id={ID} />);
        await act(async () => keepButton(m).click());
        await act(async () => { await new Promise((r) => setTimeout(r, 50)); st().syncTable("temporarySessions", []); });
        expect(m.container.textContent).toContain("Keeping this session");
        expect([...queued.values()].map((e) => e.action)).toEqual(["keepTemporary"]);
        if (away) await m.unmount();
        const sent: string[] = [];
        await act(async () => {
          st()._setDispatch(async (action: string) => { sent.push(action); throw refusal(); }, { owner });
          st()._drainOutbox();
          for (const end = Date.now() + 5000; queued.size && Date.now() < end;) await new Promise((r) => setTimeout(r, 10));
          st().syncTable("temporarySessions", []);
        });
        expect([sent, queued.size]).toEqual([["keepTemporary"], 0]);
        const seen = away ? await mount(<ConversationUnavailable id={ID} />) : m;
        expect(seen.container.textContent).not.toContain("Keeping");
        expect(seen.container.textContent).toContain("Not kept");
        await seen.unmount();
      }
    } finally { console.error = quiet; st()._setOutbox(null, null, null); st()._setDispatchError(undefined); }
  });

  // The app's failure toast (src/providers) tells every write refused for good, so the page adds no second toast for the same refusal. A
  // refusal it was not told of is the page's own to tell.
  test("a refused Keep is told in one toast, not two", async () => {
    const { applyDispatchFailure } = await import("../../lib/dispatchBinding");
    const { toast } = await import("sonner");
    const quiet = console.error; console.error = () => {};
    try {
      for (const reported of [true, false]) {
        forgetKeepNotes();
        st()._setDispatchError(reported ? applyDispatchFailure : undefined);
        st()._setDispatch(async () => { throw refusal(); }, { owner });
        useInboxStore.setState({ temporarySessions: { [ID]: expiredRow }, lastDispatchFailure: null } as any);
        const before = toast.getHistory().length;
        const m = await mount(<ConversationUnavailable id={ID} />);
        await act(async () => { keepButton(m).click(); await new Promise((r) => setTimeout(r, 30)); });
        expect(m.container.textContent).toContain("Not kept");
        expect([(st() as any).lastDispatchFailure?.action, toast.getHistory().length - before]).toEqual(reported ? ["keepTemporary", 0] : [undefined, 1]);
        await m.unmount();
      }
    } finally { console.error = quiet; st()._setDispatchError(undefined); }
  });

  // The watch reads the row coming back after the Keep took it out: another session changing before that is not an answer.
  test("a change to another session before the Keep took the row out is not a refusal, and the watch ends with the answer", async () => {
    const { useKeepOnExpiredNote } = await import("../../hooks/useKeepOnExpiredNote");
    let go!: () => void; const gate = new Promise<void>((r) => { go = r; });
    let note: any;
    function Note() { note = useKeepOnExpiredNote(ID, { row: expiredRow } as any); return null; }
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const realSubscribe = useInboxStore.subscribe;
    let live = 0;
    (useInboxStore as any).subscribe = (f: any) => { live++; const off = realSubscribe(f); let on = true; return () => { if (on) { on = false; live--; } off(); }; };
    const m = await mount(<Note />);
    try {
      await act(async () => { note.keep(async () => { await gate; }); });
      expect(live).toBe(1);
      await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: expiredRow, other: { _id: "other", conversation_id: "other", phase: "active", created_at: 5 } } } as any); });
      expect([note.keeping, note.refused]).toEqual([true, false]);
      await m.unmount();
      // A Keep still on its way outlives the view it was pressed in (the person may come back to it): the watch holds until it is answered.
      expect(live).toBe(1);
      await act(async () => { useInboxStore.setState({ temporarySessions: {} } as any); });
      await act(async () => { useInboxStore.setState({ temporarySessions: { [ID]: { ...expiredRow, phase: "kept" } } } as any); });
      expect(live).toBe(0);
    } finally { (useInboxStore as any).subscribe = realSubscribe; go(); }
  });

  // The page is one mounted note, asked for another session after the first (the address changes under it): what A's Keep pressed is A's.
  test("the Keeping note belongs to the session it was pressed on, not to the next one the page is asked for", async () => {
    const C = "k17temporaryconversationid00000c";
    const B = "k17temporaryconversationid00000b";
    st()._setDispatch(async (action: string, args: any[]) => { calls.push({ action, args }); return new Promise(() => {}); }, { owner });
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow, [C]: { ...expiredRow, _id: C, conversation_id: C, title: "Session C" } } } as any);
    const container = document.createElement("div"); document.body.appendChild(container); const root = createRoot(container);
    await act(async () => root.render(<ConversationUnavailable id={ID} />));
    await act(async () => (container.querySelector("[data-conversation-expired-keep]") as HTMLElement).click());
    expect(container.textContent).toContain("Keeping this session");
    // B is a session nobody can open: it reads as one, not as A's note.
    await act(async () => root.render(<ConversationUnavailable id={B} />));
    expect(container.textContent).not.toContain("Keeping this session");
    expect(container.textContent).not.toContain("Rename photos");
    // C expired: its own Keep, not disabled by A's.
    await act(async () => root.render(<ConversationUnavailable id={C} />));
    expect(container.textContent).toContain("Session C");
    expect((container.querySelector("[data-conversation-expired-keep]") as HTMLButtonElement).disabled).toBe(false);
    await act(async () => root.unmount());
    container.remove();
  });

  // The server never answered, so nothing is known about the row: a cached expired row does not turn into a claim about it.
  test("a lookup that failed claims nothing about the session, the owner's expired row included", async () => {
    useInboxStore.setState({ temporarySessions: { [ID]: expiredRow } } as any);
    const m = await mount(<ConversationUnavailable id={ID} failed />);
    expect(m.container.textContent).toContain("This conversation couldn't be loaded");
    expect(m.container.textContent).not.toContain("expired");
    expect(m.container.textContent).not.toContain("Rename photos");
    expect(m.container.querySelector("[data-conversation-expired]")).toBeNull();
    await m.unmount();
  });

  test("a teammate has no such row and reads the old note", async () => {
    useInboxStore.setState({ currentUser: { _id: "teammate", email: "mate@example.com" }, temporarySessions: {} } as any);
    const m = await mount(<ConversationUnavailable id={ID} />);
    expect(m.container.textContent).toContain(OLD_NOTE);
    expect(m.container.textContent).not.toContain("expired");
    expect(m.container.querySelector("[data-conversation-expired]")).toBeNull();
    await m.unmount();
  });

  test("a signed out viewer reads the old note, with no account named", async () => {
    useInboxStore.setState({ currentUser: null, temporarySessions: {} } as any);
    const m = await mount(<ConversationUnavailable id={ID} />);
    expect(m.container.textContent).toContain(OLD_NOTE);
    expect(m.container.textContent).not.toContain("Signed in as");
    await m.unmount();
  });

  test("the owner after the real delete, with the row gone from the feed, reads the old note", async () => {
    useInboxStore.setState({ temporarySessions: {} } as any);
    const m = await mount(<ConversationUnavailable id={ID} />);
    expect(m.container.textContent).toContain(OLD_NOTE);
    await m.unmount();
  });

  test("a session of the owner's that has not expired, or was kept, reads the old note too", async () => {
    for (const phase of ["active", "kept", "permanent"]) {
      useInboxStore.setState({ temporarySessions: { [ID]: { ...expiredRow, phase } } } as any);
      const m = await mount(<ConversationUnavailable id={ID} />);
      expect(m.container.textContent).toContain(OLD_NOTE);
      await m.unmount();
    }
  });

  test("every place that draws the note passes the conversation it was asked for", () => {
    for (const [file, call] of [
      ["../../app/conversation/[id]/ConversationPageClient.tsx", "<UnavailableView id={id} />"],
      ["../../app/inbox/QueuePageClient.tsx", "id={unavailableId}"],
      ["../stage/SessionPane.tsx", "<ConversationUnavailable id={sessionId}"],
    ] as const) expect(readFileSync(new URL(file, import.meta.url), "utf8")).toContain(call);
  });
});
