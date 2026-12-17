// ct-112032: a decided approval card that can no longer be changed (a silent
// blocking card once answered: answerOpenToChange is false) drew its options
// in the same rows as the live answer buttons, descriptions included, with
// only a check on the chosen one, and said the answer again in the footer. A
// person clicked the "Approve merge" row and its description twice after the
// answer was on record, and nothing happened. A settled page's options
// collapse into one outcome line where the options were: the chosen label
// once, who answered, nothing that looks pressable. A decision a person may
// still change keeps its live controls.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/decisions/sd-1" });
const restoreGlobals = replaceGlobals({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
  KeyboardEvent: dom.window.KeyboardEvent, MouseEvent: dom.window.MouseEvent, Event: dom.window.Event,
  localStorage: dom.window.localStorage, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true, CSS: { escape: (s: string) => s }, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (f: any) => setTimeout(f, 0), cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IntersectionObserver: class { observe() {} disconnect() {} },
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

mock.module("next/link", () => ({ default: ({ href, children, ...rest }: any) => React.createElement("a", { href, ...rest }, children) }));
mock.module("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(), usePathname: () => "/decisions/sd-1", useShellPathname: () => "/decisions/sd-1", useParams: () => ({}),
}));
const convexReact = await import("convex/react");
mock.module("convex/react", () => ({ ...convexReact, useQuery: () => undefined, useQueries: () => ({}), useMutation: () => async () => undefined, useConvex: () => ({ query: async () => null, mutation: async () => null }) }));
const noThrow = await import("../../../hooks/useQueryNoThrow");
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...noThrow, useQueryNoThrow: () => ({ data: undefined }) }));
const realQueue = { ...(await import("../../../hooks/useDecisionQueue")) };
mock.module("../../../hooks/useDecisionQueue", () => ({ ...realQueue, useDecisionQueue: () => [] }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../../store/inboxStore");
const { DecisionDocument } = await import("../DecisionDocument");
const { MemoryRouter } = await import("react-router");

const NOW = Date.now();
const APPROVE = "Approve merge";
const APPROVE_WHY = "Merges it; it goes live with the next deploy";
const HOLD = "Hold it";
const HOLD_WHY = "Leaves the branch unmerged for now";

const approval = (over: Record<string, unknown> = {}) => ({
  _id: "d1", short_id: "sd-1", conversation_id: "c1", session_id: "s1", question: "Merge the fix for the sync race?",
  options: [{ label: APPROVE, description: APPROVE_WHY }, { label: HOLD, description: HOLD_WHY }],
  blocking: true, status: "answered", answer_index: 0, resolved_at: NOW - 60_000, created_at: NOW - 600_000,
  answered_by: { kind: "user", id: "u2" }, ...over,
});

function seed(row: Record<string, unknown>) {
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" }, tasks: {}, decisionStacks: {},
    sessionDecisions: { d1: row },
    decisionDetails: {
      d1: { _id: "d1", decision: row, doc: null, task: null, stack: null, ladder: [], asked_users: [{ _id: "u2", name: "Ashot" }], holder_role: null, grant_offer: null, grant: null },
    },
  } as any);
}

async function mount() {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => { root.render(<MemoryRouter><DecisionDocument id="d1" /></MemoryRouter>); });
  return { host, unmount: () => act(async () => { root.unmount(); host.remove(); }) };
}
const count = (hay: string, needle: string) => hay.split(needle).length - 1;
const pressable = (host: Element) => [...host.querySelectorAll("button, [role=button], [data-option]")];

beforeEach(() => { document.body.innerHTML = ""; });

test("an answered silent approval says its answer once, as an outcome line where the options were", async () => {
  seed(approval({ silent: true }));
  const { host, unmount } = await mount();
  const text = host.textContent ?? "";

  // The rows that looked like buttons are gone: no option rows, no descriptions, no unchosen option.
  expect(host.querySelectorAll("[data-option]").length).toBe(0);
  expect(text).not.toContain(APPROVE_WHY);
  expect(text).not.toContain(HOLD);
  expect(text).not.toContain(HOLD_WHY);

  // The answer is said once, with who answered.
  expect(count(text, APPROVE)).toBe(1);
  expect(text).toContain("answered by");
  expect(text).toContain("Ashot");

  // Nothing that carries the recorded answer looks pressable.
  for (const el of pressable(host)) expect(el.textContent ?? "").not.toContain(APPROVE);
  await unmount();
}, 30_000);

test("an answered decision a person may still change keeps its live option controls", async () => {
  seed(approval());
  const { host, unmount } = await mount();
  const text = host.textContent ?? "";
  expect(text).toContain("Change your answer");
  expect(text).toContain(HOLD);
  expect(host.querySelectorAll("[data-option]").length).toBeGreaterThan(0);
  await unmount();
}, 30_000);

test("a settled answer with no answerer on record still says when it was answered", async () => {
  seed(approval({ silent: true, answered_by: undefined }));
  const { host, unmount } = await mount();
  const text = host.textContent ?? "";
  expect(count(text, APPROVE)).toBe(1);
  expect(text).toContain("Answered 1m ago");
  await unmount();
}, 30_000);

// ct-112359: an approval card is answered once (its answer merged, revised or dropped the change), so its answered
// page offers nothing to pick: the server would drop a second answer.
test("an answered approval card offers no option to change its answer", async () => {
  seed(approval({ approval_card: true }));
  const { host, unmount } = await mount();
  const text = host.textContent ?? "";
  expect(host.querySelectorAll("[data-option]").length).toBe(0);
  expect(text).not.toContain("Change your answer");
  expect(text).not.toContain(HOLD);
  expect(count(text, APPROVE)).toBe(1);
  for (const el of pressable(host)) expect(el.textContent ?? "").not.toContain(APPROVE);
  await unmount();
}, 30_000);
