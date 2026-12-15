// ct-112119: pressing an answer that needs no Touch ID (a plain question, a
// `cast decide --run` card's Yes such as sd-6836's) turns the decision page's
// header from "Waiting on you" to answered in the same render, before any
// server reply, whether the viewer's queue holds the decision's row or only
// the page's own copy (decisionDetails) does; and a second press of the same
// option sends no second answer.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { RUN_OPTIONS } from "@codecast/shared/contracts/commandRun";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-6836" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, Event: dom.window.Event,
  localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (s: string) => s }, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
});

mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(), usePathname: () => "/decisions/sd-6836", useShellPathname: () => "/decisions/sd-6836", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
// No server reply ever arrives: what the page shows comes from the store alone.
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null, action: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
const { MemoryRouter } = await import("react-router");

const s = () => useInboxStore.getState() as any;
const dispatched: { action: string; args: unknown }[] = [];
const owner = {};
s()._setDispatch(async (action: string, args: unknown) => { dispatched.push({ action, args }); return null; }, { owner });
afterAll(() => { s()._clearDispatch(owner); closeDomWindow(dom); restoreGlobals(); });

const D = "d".repeat(32);
const NOW = Date.now();
const plain = { _id: D, short_id: "sd-1", conversation_id: "c1", session_id: "s1", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], blocking: true, status: "pending", created_at: NOW - 60_000, asked_user_ids: ["u1"] };
// sd-6836's shape: a `cast decide --run` card whose Yes runs a command on the machine.
const runCard = { ...plain, short_id: "sd-6836", question: "Send the fix for calls recording yeses nobody gave?", options: RUN_OPTIONS.map((o) => ({ ...o })), run: { argv: ["flow", "run"], state: "waiting" } };

beforeEach(() => {
  dispatched.length = 0;
  useInboxStore.setState({ currentUser: { _id: "u1", name: "Me" }, tasks: {}, decisionStacks: {}, decisionDetails: {}, sessionDecisions: {}, pending: {} } as any);
});

function hold(decision: any, where: "queue" | "page") {
  // The page's own copy is always there; the queue row only when the viewer's queue holds it.
  s().syncTable("decisionDetails", [{ _id: D, decision, doc: null, task: null, stack: null, ladder: [], asked_users: [{ _id: "u1", name: "Me" }], holder_role: null, grant_offer: null, grant: null }]);
  if (where === "queue") useInboxStore.setState({ sessionDecisions: { [D]: { ...decision, in_queue: true } } } as any);
}

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionDocument id={D} pager={false} /></MemoryRouter>); });
  return { host, unmount: () => act(async () => root.unmount()) };
}
const header = (host: Element) => host.querySelector("header")?.textContent ?? "";
const yes = (host: Element) => host.querySelector('[data-option="0"]') as HTMLButtonElement | null;
// The answer as the server and the asking agent receive it: the decision's
// resolution, and (for a plain card) its "Decision: …" message into the session.
// A --run card's Yes is the server's to deliver once the command runs, so it sends no message.
const resolutions = () => dispatched.filter((d) => d.action === "answerDecision");
const messages = () => dispatched.filter((d) => d.action === "sendMessage" && JSON.stringify(d.args ?? "").includes("Decision:"));

for (const [name, card] of [["a plain question", plain], ["a --run card's Yes", runCard]] as const) {
  for (const where of ["queue", "page"] as const) {
    test(`${name}, held ${where === "queue" ? "in the viewer's queue" : "only as the page's copy"}: the header turns answered in the same render, and a second press sends nothing more`, async () => {
      hold(card, where);
      const { host, unmount } = await mount();
      expect(header(host)).toContain("Waiting on you");
      // A --run card shows its Approve as "Yes", the button the person pressed on sd-6836.
      expect(yes(host)?.textContent).toContain("Yes");

      // act flushes React only; no dispatch reply is awaited before reading the page.
      act(() => { yes(host)!.click(); });
      expect(header(host)).not.toContain("Waiting on you");
      expect(s().sessionDecisions[D]?.status).toBe("answered");
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(resolutions()).toHaveLength(1);
      expect(messages()).toHaveLength(card.run ? 0 : 1);

      const again = yes(host);
      if (again && !again.disabled) await act(async () => { again.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
      expect(messages()).toHaveLength(card.run ? 0 : 1);
      expect(s().sessionDecisions[D]?.status).toBe("answered");
      await unmount();
    }, 30_000);
  }
}
