// ct-102772: a Needs-you row whose pinned You: line sends the person to
// questions in the thread ("answer the 5 questions in the thread") must give
// one press that opens the conversation AT those questions: the latest agent
// message written before the state (thread_state_msg_count / thread_state_at
// locate it), not wherever the thread happens to scroll. Today the row only
// opens the conversation, and in replay rp-28348 the person clicked ~30 times
// through a four-paragraph reply and left without answering.
//
// The check is deliberately agnostic about where the press lives: the row's
// own click carrying the anchor, or a control on the row (a button, or a link
// to #msg-<id>), both pass. What fails is a row on which no press reaches the
// questions.
import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://app.test/inbox", pretendToBeVisual: true });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  localStorage: dom.window.localStorage,
  HTMLElement: dom.window.HTMLElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  HTMLAnchorElement: dom.window.HTMLAnchorElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  Event: dom.window.Event,
  CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.MouseEvent,
  FocusEvent: dom.window.FocusEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  DocumentFragment: dom.window.DocumentFragment,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
});
(globalThis as any).ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
(globalThis as any).getComputedStyle ??= dom.window.getComputedStyle.bind(dom.window);
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { ConvexProvider } = await import("convex/react");
const { MemoryRouter } = await import("react-router");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { ThemeContext } = await import("../ThemeProvider");
const { useInboxStore } = await import("../../store/inboxStore");
const { SessionCard } = await import("./SessionCard");

const NOW = Date.now();
const STATE_AT = NOW - 12 * 3_600_000;
const ID = "jx7000000000000000000000000000ny1";
const ASK = "msg-ask-0000000000000000000000001";
const LONG_REPLY = [
  "Parallelism inside one /implement session mostly doesn't pay, so I've changed /implement to run one editing agent at a time.",
  "Memory: each worker holds its own program, so four of them pushed the box into swap.",
  "Latency: the wins we measured came from overlap with tests, not from parallel edits.",
  "Questions for you: 1. hosts? 2. latency target? 3. yielding? 4. overlap? 5. codecast pool?",
].join("\n\n");

// Six messages existed when the state was written (thread_state_msg_count);
// the last agent message among them holds the questions. Three more arrived
// after the state, an agent message among them, so "the latest agent message"
// alone is the wrong anchor.
const msg = (i: number, role: string, at: number, content: string, id = `msg-${i}`) =>
  ({ _id: id, message_uuid: `u-${i}`, role, timestamp: at, content });
const messages = [
  msg(0, "user", STATE_AT - 60 * 60_000, "Tune parallelism memory for /implement"),
  msg(1, "assistant", STATE_AT - 55 * 60_000, "Looking at how workers share memory."),
  msg(2, "user", STATE_AT - 40 * 60_000, "Measure it on the cloud host too"),
  msg(3, "assistant", STATE_AT - 30 * 60_000, "Measured; writing it up."),
  msg(4, "user", STATE_AT - 20 * 60_000, "ok"),
  msg(5, "assistant", STATE_AT - 60_000, LONG_REPLY, ASK),
  msg(6, "user", STATE_AT + 60 * 60_000, "will look later"),
  msg(7, "assistant", STATE_AT + 61 * 60_000, "Noted, holding until you answer."),
  msg(8, "user", STATE_AT + 62 * 60_000, "ping"),
];

const row = {
  _id: ID,
  session_id: "s-ny1",
  agent_type: "claude_code",
  title: "Parallelism memory tuning",
  message_count: messages.length,
  updated_at: STATE_AT + 62 * 60_000,
  agent_status_updated_at: STATE_AT,
  started_at: STATE_AT - 2 * 3_600_000,
  last_heartbeat: NOW - 1_000,
  is_idle: true,
  agent_status: "idle",
  has_pending: false,
  is_connected: true,
  project_path: "/src/codecast",
  git_root: "/src/codecast",
  user_id: "me",
  thread_state: "Parallelism memory tuning\nYou: answer the 5 questions in the thread (hosts, latency, yielding, overlap, codecast pool)",
  thread_state_status: "blocked",
  thread_state_at: STATE_AT,
  thread_state_msg_count: 6,
} as any;

useInboxStore.setState({ currentUser: { _id: "me", name: "Me" }, clientStateInitialized: true } as any);
useInboxStore.getState().syncTable("sessions", [row]);
useInboxStore.setState((s: any) => ({ messages: { ...s.messages, [ID]: messages } }) as any);

// Every navigation the press makes, through the store's one open path.
type Nav = { id: string; opts?: { scrollToMessageId?: string | null; scrollToMessageTimestamp?: number | null } };
const navs: Nav[] = [];
useInboxStore.setState({ requestNavigate: (id: string, opts?: Nav["opts"]) => { navs.push({ id, opts }); } } as any);

const convex = offlineConvexClient("https://example.convex.cloud");
const host = document.createElement("div");
document.body.appendChild(host);
const root = createRoot(host);

// The rail's own open (useOpenSession) ends in requestNavigate for the id.
const openLikeTheRail = (s: { _id: string }) => useInboxStore.getState().requestNavigate(s._id, { source: "gesture" } as any);

const theme = (visualStyle: string) => ({ theme: "light", toggleTheme: () => {}, visualStyle, setVisualStyle: () => {} }) as any;
async function mount(visualStyle: string, session = row) {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={theme(visualStyle)}>
        <MemoryRouter>
          <ConvexProvider client={convex}>
            <SessionCard
              session={session}
              isActive={false}
              globalIndex={0}
              sectionStatus="blocked"
              onSelect={openLikeTheRail}
              onClose={() => {}}
              onPin={() => {}}
              onKill={() => {}}
              onRestore={() => {}}
              onDefer={() => {}}
              onCardContextMenu={() => {}}
              sessionLabel={null}
              isFavorite={false}
            />
          </ConvexProvider>
        </MemoryRouter>
      </ThemeContext.Provider>,
    );
  });
}

// Controls on the row that are about something else entirely; pressing them
// proves nothing about reaching the questions.
const UNRELATED = /^(pin|unpin|label session|close|kill|restore|defer|favorite|unfavorite|subagent|remove from list)$/i;

// Press the row itself, then every other control on it, and report whether
// any press opened the conversation at the questions (a navigation carrying
// the anchor, or a link to the anchored message).
async function anyPressReachesQuestions(): Promise<{ reached: boolean; pressed: string[] }> {
  const card = host.querySelector("[data-session-id]")!;
  expect(card).not.toBeNull();
  const pressed: string[] = [];
  const hitsAnchor = () => navs.some((n) => n.id === ID && n.opts?.scrollToMessageId === ASK);
  const links = [...card.querySelectorAll("a[href]")].map((a) => a.getAttribute("href") ?? "");
  if (links.some((h) => h.includes(ASK))) return { reached: true, pressed: ["link"] };
  const targets = [
    ...card.querySelectorAll("[role=button], button, a"),
  ].filter((el) => !UNRELATED.test((el.getAttribute("aria-label") ?? "").trim()));
  for (const el of targets) {
    navs.length = 0;
    pressed.push(el.getAttribute("aria-label") ?? el.textContent?.slice(0, 40) ?? el.tagName);
    await act(async () => {
      el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    if (hitsAnchor()) return { reached: true, pressed };
  }
  return { reached: false, pressed };
}

describe("ct-102772: a Needs-you row that sends the person to questions in the thread", () => {
  for (const style of ["classic", "modern"]) {
    test(`${style}: one press on the row opens the conversation at the agent message holding the questions`, async () => {
      await mount(style);
      // The row is the Needs-you row and shows the You: line that points into the thread.
      expect(host.textContent).toContain("answer the 5 questions in the thread");
      const { reached, pressed } = await anyPressReachesQuestions();
      if (!reached) {
        throw new Error(
          `no press on the Needs-you row opens the thread at the questions (${ASK}); pressed: ${JSON.stringify(pressed)}; ` +
          `navigations from the last press: ${JSON.stringify(navs)}`,
        );
      }
      expect(reached).toBe(true);
    });
  }

  test("a state with no message count still opens the conversation as today, no anchor and no error", async () => {
    await mount("classic", { ...row, thread_state_msg_count: null });
    navs.length = 0;
    const main = host.querySelector("[data-session-id] [role=button]")!;
    await act(async () => { main.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true })); });
    expect(navs.length).toBeGreaterThan(0);
    expect(navs.every((n) => n.id === ID && !n.opts?.scrollToMessageId)).toBe(true);
  });
});
