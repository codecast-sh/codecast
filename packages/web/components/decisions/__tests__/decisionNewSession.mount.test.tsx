import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// An open decision can be handed to a fresh agent session in one press (ct-104755):
// beside "pass to…" sits an action that opens the new-session composer already
// holding the decision's reference, so nobody shares, copies a link, opens a
// composer and pastes it by hand. Nothing is created until the person sends.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
import { useInboxStore } from "../../../store/inboxStore";
import { DecisionAnswerControls } from "../DecisionAnswerControls";
import { closeDomWindow } from "../../../test-helpers/domGlobals";
import { withTeamRoster } from "../../../test-helpers/teamRoster";
import { offlineConvexClient } from "../../../test-helpers/offlineConvex";
import { ConvexProvider } from "convex/react";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/questions" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const convex = offlineConvexClient();
const decision: any = {
  _id: "d1", short_id: "sd-4242", conversation_id: "c1", team_id: "t1", question: "Gate the runs?",
  options: [{ label: "Gate" }, { label: "Leave" }], kind: "single", status: "pending", blocking: true,
  holder_key: "user:u1", holder: { kind: "user", id: "u1" },
};
beforeEach(() => {
  useInboxStore.setState({
    currentUser: { _id: "u1", name: "Me" },
    ...withTeamRoster([{ _id: "u1", name: "Me", role: "member" }, { _id: "u2", name: "Sam", role: "member" }], { team: "t1", clientState: useInboxStore.getState().clientState }),
    sessionDecisions: { d1: decision },
    composes: [],
  } as any);
});

async function mount(ui: React.ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(() => root.render(<ConvexProvider client={convex}>{ui}</ConvexProvider>));
  return { container, unmount: () => act(() => root.unmount()) };
}
const newSessionButton = (root: Element) =>
  [...root.querySelectorAll("button, a")].find((b) => /new (agent )?session|new agent/i.test(b.textContent ?? "")) as HTMLElement | undefined;

test("an open decision offers a New session action that opens a composer holding the decision", async () => {
  const { container, unmount } = await mount(<DecisionAnswerControls decision={decision} onAnswer={() => {}} onDismiss={() => {}} />);
  const btn = newSessionButton(container);
  expect(btn, "no 'New session' action beside 'pass to…' on an open decision").toBeDefined();
  await act(async () => { btn!.click(); });
  const composes = useInboxStore.getState().composes as any[];
  expect(composes.length).toBe(1);
  expect(String(composes[0].initialQuery ?? "")).toContain("sd-4242");
  // Opening the composer decides nothing: the decision stays open with its holder.
  expect((useInboxStore.getState() as any).sessionDecisions.d1.status).toBe("pending");
  expect((useInboxStore.getState() as any).sessionDecisions.d1.holder_key).toBe("user:u1");
  unmount();
}, 30_000);

test("an answered decision offers no New session action", async () => {
  const answered = { ...decision, status: "answered", answer_index: 0 };
  const { container, unmount } = await mount(<DecisionAnswerControls decision={answered} onAnswer={() => {}} onDismiss={() => {}} />);
  expect(newSessionButton(container)).toBeUndefined();
  unmount();
});
