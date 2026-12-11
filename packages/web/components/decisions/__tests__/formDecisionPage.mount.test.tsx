import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-108737: a form decision's own page answers where it says it waits on
// you. The fields that answer it sit straight under the question and its
// context, as the session card draws them, before the team's comments, the
// report and the recommendation; no option rows that can't be picked and no
// text line that only names the fields stand in for them.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));

import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-77" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { DecisionDocument } = await import("../DecisionDocument");
const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

const T = 1_800_000_000_000;
const decision: any = {
  _id: "d-form", short_id: "sd-77", conversation_id: "c1", session_id: "s1",
  question: "What should the calendar lane show by default?",
  context_md: "The lane redesign is done. Two settings are still open.",
  kind: "form", blocking: true, status: "pending", created_at: T,
  options: [{ label: "Week view" }, { label: "Day view" }],
  form: { fields: [
    { key: "view", label: "Default view", type: "select", options: ["week", "day"] },
    { key: "start", label: "Start hour", type: "number" },
  ] },
};

test("a form decision's page draws its fields under the question, before comments, with no stand-ins", async () => {
  useInboxStore.setState((s: any) => ({
    currentUser: { _id: "u1", name: "Ashot" },
    sessionDecisions: { ...s.sessionDecisions, [decision._id]: decision },
    decisionDetails: { ...s.decisionDetails, [decision._id]: { _id: decision._id, decision, doc: null, task: null, stack: null, ladder: [], asked_users: [], holder_role: null, grant_offer: null, grant: null } },
  }) as any);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter><DecisionDocument id="d-form" /></MemoryRouter></ConvexProvider>));

  const field = container.querySelector("select, input") as HTMLElement | null;
  expect(field).not.toBeNull();
  const discuss = container.querySelector("[data-decision-discuss]") as HTMLElement | null;
  expect(discuss).not.toBeNull();
  // The answer reads before the team's comment button, as on the session card.
  const fieldFirst = !!(field!.compareDocumentPosition(discuss!) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING);
  expect({ fieldsBeforeComments: fieldFirst }).toEqual({ fieldsBeforeComments: true });
  // No line that only names the fields and their input types.
  expect(container.textContent ?? "").not.toContain("Fields: Default view (select)");
  // No option rows a reader can't pick while the decision waits on them.
  expect(container.querySelectorAll("div[data-option]").length).toBe(0);

  await act(() => root.unmount());
}, 30_000);
