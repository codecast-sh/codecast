import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-103803: `cast decide edit` rewrites an open decision's question and
// context in place (sessionDecisions.edit patches them and bumps updated_at),
// keeping its age and queue place. A person who has the decision page open
// must be able to tell the words they are judging changed under them: the
// page says so, rather than still reading "asked 10m ago" as if nothing moved.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-edit" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  location: dom.window.location,
  Element: dom.window.Element,
  HTMLElement: dom.window.HTMLElement,
  HTMLTextAreaElement: dom.window.HTMLTextAreaElement,
  Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent,
  Event: dom.window.Event,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});

// No server: every query stays loading, so the page paints from the store row alone.
const realConvexReact = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({
  ...realConvexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => null,
  useAction: () => async () => null,
  useConvex: () => ({ query: async () => null, mutation: async () => null }),
}));

const React = await import("react");
const act: <T>(cb: () => T | Promise<T>) => Promise<T> = (React as any).act;
const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const ID = "decisioneditinplace0000000000001";
const asked = Date.now() - 10 * 60_000;
const original = {
  _id: ID, short_id: "sd-edit", conversation_id: "c-edit", session_id: "s-edit",
  question: "How should X be added to Beeper?",
  context_md: "What I found: the M2's Beeper server offers X as a Cloud connection with four sign-in options: password (declined), cookies, passcode, phone.",
  options: [{ label: "Add it on your phone" }, { label: "Add it through the Vault" }],
  kind: "single", status: "pending", blocking: true, created_at: asked, updated_at: asked,
};

test("an open decision rewritten in place while its page is open says it changed", async () => {
  useInboxStore.setState((s: any) => ({ sessionDecisions: { ...s.sessionDecisions, [ID]: { ...original } } }));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={["/decisions/sd-edit"]}><DecisionDocument id={ID} pager={false} /></MemoryRouter>));

  const header = () => container.querySelector("header")?.textContent ?? "";
  expect(container.textContent).toContain("How should X be added to Beeper?");
  expect(header()).toContain("asked");
  // Unedited, the page claims no change.
  expect(header()).not.toMatch(/edited|changed|updated|reworded/i);

  // The asking agent runs `cast decide edit`: the server patches the wording in place and bumps updated_at.
  await act(async () => {
    useInboxStore.setState((s: any) => ({
      sessionDecisions: {
        ...s.sessionDecisions,
        [ID]: {
          ...original,
          question: "How should X be added to Beeper, now that cookies are offered?",
          context_md: "What I found: the M2's Beeper server offers X as a Cloud connection with four sign-in options: password, cookies, passcode, phone.",
          options: [{ label: "Add it on your phone (no credential passes through an agent)" }, { label: "Add it through the Vault" }],
          updated_at: Date.now(),
        },
      },
    }));
  });

  expect(container.textContent).toContain("now that cookies are offered");
  // The miss: nothing on the page tells the reader the words changed.
  expect(header()).toMatch(/edited|changed|updated|reworded/i);

  await act(async () => root.unmount());
}, 60_000);
