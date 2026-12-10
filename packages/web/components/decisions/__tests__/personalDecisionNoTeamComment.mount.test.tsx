import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-108598: a decision only its person and their agent can act on has no
// team to comment to. Its page answers the agent (the options, "Or answer in
// your own words"), and must not also offer "Comment for the team", which no
// teammate reads: a person once clicked it three times before finding the box
// that reaches the agent. A team decision keeps the button.
//
// The rows are what the server sends today (getWithDoc returns the raw
// session_decisions row): a personal session's decision carries no team_id
// (lib/decisionTeam.ts: "unset is personal"); a team session's carries its team.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
const realWorkflows = await import("../../../hooks/useSyncWorkflows");
mock.module("../../../hooks/useSyncWorkflows", () => ({ ...realWorkflows, useSyncWorkflowRun: () => ({ ready: true }) }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));

import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-9" });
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
const { DecisionDocument } = await import("../DecisionDocument");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const convex = offlineConvexClient("https://example.convex.cloud");
afterAll(() => { void convex.close(); closeDomWindow(dom); restoreGlobals(); });

const T = 1_800_000_000_000;
function row(extra: Record<string, unknown>): any {
  return {
    _id: "d1", short_id: "sd-9", conversation_id: "c1", session_id: "s1", user_id: "u1", question: "Ship the cart fix?",
    options: [{ label: "Ship" }, { label: "Revise" }], blocking: true, status: "pending", kind: "single", created_at: T,
    in_queue: true, ...extra,
  };
}

function seed(decision: any) {
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Ashot" },
    sessionDecisions: { d1: decision },
    decisionDetails: { d1: { _id: "d1", decision, doc: null, task: null, stack: null, ladder: [], asked_users: [], holder_role: null, grant_offer: null, grant: null } },
    decisionComments: {},
    decisionThreads: {},
  } as any);
}

async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}><MemoryRouter><DecisionDocument id="d1" pager={false} /></MemoryRouter></ConvexProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return { container, unmount: () => act(() => root.unmount()) };
}

const teamCommentButton = (c: HTMLElement) =>
  [...c.querySelectorAll("button")].find((b) => /Comment for the team/.test(b.textContent ?? ""));
const ownWords = (c: HTMLElement) =>
  [...c.querySelectorAll("button")].find((b) => /answer in your own words/i.test(b.textContent ?? ""));

beforeEach(() => { document.body.innerHTML = ""; });

test("a personal decision's page answers the agent and offers no team comment box", async () => {
  seed(row({}));
  const { container, unmount } = await mount();
  // The page did render its answer surface: the miss is the extra box, not a blank page.
  expect(container.textContent).toContain("Ship the cart fix?");
  expect(ownWords(container)).toBeTruthy();
  expect(teamCommentButton(container)).toBeUndefined();
  await unmount();
});

test("a team decision keeps Comment for the team", async () => {
  seed(row({ team_id: "t1", line_workspace: "team:t1" }));
  const { container, unmount } = await mount();
  expect(ownWords(container)).toBeTruthy();
  expect(teamCommentButton(container)).toBeTruthy();
  await unmount();
});
