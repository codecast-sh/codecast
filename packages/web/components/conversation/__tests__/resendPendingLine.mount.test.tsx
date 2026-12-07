// A message the daemon stopped delivering shows a "Not delivered" row with
// "Send again". Pressing it puts a new pending bubble in the conversation. That
// bubble's waiting line must say it is the message going out again after a
// failed delivery, not the generic first-send "Queued — delivering your message
// to the agent", or the person cannot tell the retry from a first try (ct-106484,
// replay rp-36311: the resend sat under that line until the person cancelled it).
// A first send to the same session keeps the ordinary line.
// The pending bubble is drawn with the props ConversationView gives a pending
// row (components/ConversationView.tsx, the UserPrompt for msg._isOptimistic).
// Run: bun test components/conversation/__tests__/resendPendingLine.mount.test.tsx
import { replaceGlobals } from "../../../test-helpers/globals";
import { afterAll, afterEach, expect, jest, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const convexReact = await import("convex/react");
mock.module("convex/react", () => ({
  ...convexReact,
  useQuery: () => undefined,
  useQueries: () => ({}),
  useMutation: () => async () => undefined,
  useAction: () => async () => undefined,
  useConvex: () => ({ query: async () => null, mutation: async () => null, connectionState: () => ({ isWebSocketConnected: true }), subscribeToConnectionState: () => () => {} }),
}));
mock.module("next/link", () => ({
  default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a>,
}));

const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const act: <T>(cb: () => T) => T = (React as any).act;
const { useInboxStore } = await import("../../../store/inboxStore");
const { UserPrompt } = await import("../blocks/turnBlocks");
const { DeliveryFailedBlock } = await import("../blocks/deliveryFailedBlock");
const { formatDeliveryFailedNotice, parseDeliveryFailedNotice, DELIVERY_FAILED_SUBTYPE } = await import("@codecast/shared/contracts/deliveryFailed");

const CONV = "resendconv".padEnd(32, "0");
const TEXT = "!git status";
const GENERIC = "Queued — delivering your message to the agent";
const noticeContent = formatDeliveryFailedNotice({ writes: 3, submitted: false, message: TEXT });
const notice = parseDeliveryFailedNotice(noticeContent)!;

function seed() {
  const failedAt = Date.now() - 60_000;
  useInboxStore.setState({
    sessions: { [CONV]: { _id: CONV, session_id: "s-r", agent_type: "claude_code", title: "Resend", message_count: 4, updated_at: failedAt, agent_status: "connected" } },
    conversations: {},
    pending: {},
    pendingMessages: {},
    workQueuePlaces: null,
    currentUser: { _id: "u-resend", name: "Pat" },
    messages: { [CONV]: [{ _id: "m-failed", role: "system", subtype: DELIVERY_FAILED_SUBTYPE, content: noticeContent, timestamp: failedAt }] },
    // The send itself goes nowhere in a test; the bubble is what is checked.
    sendMessage: () => {},
  } as any);
}

function render(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(<MemoryRouter>{el}</MemoryRouter>));
  return { host, unmount: () => { act(() => root.unmount()); host.remove(); } };
}

// The pending bubble exactly as ConversationView draws a pending row.
function drawPendingRow() {
  const msg = (useInboxStore.getState() as any).pendingMessages[CONV]?.at(-1);
  expect(msg?._isOptimistic).toBe(true);
  const row = render(
    <UserPrompt content={msg.content} timestamp={msg.timestamp} messageId={msg._id} conversationId={CONV as any} isPending={!!msg._isOptimistic} isQueued={!!msg._isQueued} agentStatus="connected" />,
  );
  // Past the 20s grace, when the waiting line shows (still inside the boot budget).
  act(() => { jest.advanceTimersByTime(25_000); });
  return row;
}

afterEach(() => jest.useRealTimers());

test("a message sent again from a failed delivery does not wait under the generic first-send line", () => {
  jest.useFakeTimers();
  seed();
  const failed = render(<DeliveryFailedBlock notice={notice} conversationId={CONV} timestamp={Date.now() - 60_000} />);
  const sendAgain = [...failed.host.querySelectorAll("button")].find((b) => b.textContent === "Send again");
  expect(sendAgain).toBeDefined();
  act(() => { sendAgain!.click(); });

  const row = drawPendingRow();
  const text = row.host.textContent ?? "";
  // The resend must read as a second attempt after a failed delivery...
  expect(text).not.toContain(GENERIC);
  expect(text).toMatch(/again|retry|resen|second|attempt|didn.t deliver|not delivered|failed/i);
  // ...and the person can still call it off.
  expect([...row.host.querySelectorAll("button")].some((b) => /cancel/i.test(b.textContent ?? "") || /cancel/i.test(b.getAttribute("aria-label") ?? "") || /cancel/i.test(b.getAttribute("title") ?? ""))).toBe(true);
  row.unmount();
  failed.unmount();
});

test("a first send to the same session keeps the ordinary queued line", () => {
  jest.useFakeTimers();
  seed();
  useInboxStore.setState({ messages: { [CONV]: [] } } as any);
  act(() => { useInboxStore.getState().addOptimisticMessage(CONV, "please review"); });
  const row = drawPendingRow();
  expect(row.host.querySelector("[data-testid=pending-message-queued]")?.textContent).toContain(GENERIC);
  row.unmount();
});
