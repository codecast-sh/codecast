import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import "fake-indexeddb/auto";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-104873: a teammate viewing someone else's session (/conversation/<id>,
// opened from the inbox) saw the Defer / Stash / Close row under the composer,
// but the row could not act on the session on screen. Its target is
// focusedActionSessionId (heldViewId ?? viewingDismissedId ?? currentSessionId),
// which a non-owner viewer never sets: the verbs sat greyed with
// pointer-events-none, or acted on a stale session of the viewer's own that is
// not on screen. A teammate's session is read-only for triage (as
// isForeignSession in SessionCardView), so the row must not be drawn there,
// and no verb may act on a session other than the one on screen.

const dom = new JSDOM(`<!doctype html><div id="root"></div>`, { url: "https://local.codecast.sh/inbox" });
const keys = ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent", "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
const saved = Object.fromEntries(keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
for (const k of keys) {
  Object.defineProperty(globalThis, k, { value: k === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as any)[k], configurable: true, writable: true });
}

const calls: string[] = [];
const realTriage = { ...(await import("../useTriageActions")) };
const stubTriage = {
  hide: (id: string, mode: string) => { calls.push(`${mode}:${id}`); },
  park: (id: string, verb: string) => { calls.push(`${verb}:${id}`); },
  pin: (id: string) => { calls.push(`pin:${id}`); },
  label: (id: string) => { calls.push(`label:${id}`); },
  closeOverlayIfCurrent: () => false,
};
mock.module("../useTriageActions", () => ({ ...realTriage, useTriageActions: () => stubTriage }));
let pathname = "/inbox";
mock.module("next/navigation", () => ({
  usePathname: () => pathname,
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => ({ get: () => null }),
}));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ShortcutProvider } = await import("../../../shortcuts/ShortcutProvider");
const { useInboxStore } = await import("../../../store/inboxStore");
const { declareViewNav } = await import("../../../store/viewNav");
const { TriageBar } = await import("../TriageBar");

const host = document.getElementById("root")!;
const root = createRoot(host);

const ME = "user_me";
const TEAMMATE = "user_teammate";

async function view(onScreen: string, currentSessionId: string | null) {
  pathname = `/conversation/${onScreen}`;
  declareViewNav("gesture");
  useInboxStore.setState({
    currentUser: { _id: ME },
    sessions: {
      mine: { _id: "mine", user_id: ME },
      theirs: { _id: "theirs", user_id: TEAMMATE },
    },
    currentConversation: { _id: onScreen, source: "inbox" },
    currentSessionId,
    viewingDismissedId: null,
    heldViewId: null,
  } as any);
  await act(async () => {
    root.render(<MemoryRouter initialEntries={[pathname]}><ShortcutProvider><TriageBar /></ShortcutProvider></MemoryRouter>);
  });
}

async function clickVerb(id: string) {
  const btn = host.querySelector(`[data-triage-verb="${id}"]`) as HTMLButtonElement | null;
  if (!btn) return;
  await act(async () => { btn.click(); });
}

beforeEach(() => { calls.length = 0; });

afterAll(async () => {
  await act(async () => { root.unmount(); });
  closeDomWindow(dom);
  for (const [k, d] of Object.entries(saved)) {
    if (d) Object.defineProperty(globalThis, k, d);
    else Reflect.deleteProperty(globalThis, k);
  }
});

test("guard: on the viewer's own session the row is drawn and Defer defers that session", async () => {
  await view("mine", "mine");
  expect(host.querySelector("[data-triage-bar]")).not.toBeNull();
  await clickVerb("defer");
  expect(calls).toEqual(["defer:mine"]);
});

test("a teammate's session the viewer never focused draws no dead row of greyed verbs", async () => {
  await view("theirs", null);
  expect(host.querySelector("[data-triage-bar]")).toBeNull();
});

test("a teammate's session with a stale pointer to the viewer's own session: no row, and Defer touches nothing off screen", async () => {
  await view("theirs", "mine");
  await clickVerb("defer");
  await clickVerb("stash");
  expect(calls).toEqual([]);
  expect(host.querySelector("[data-triage-bar]")).toBeNull();
});

test("a teammate's session is read-only for triage: no row that would defer or stash it in its owner's inbox", async () => {
  await view("theirs", "theirs");
  await clickVerb("defer");
  expect(calls).toEqual([]);
  expect(host.querySelector("[data-triage-bar]")).toBeNull();
});
