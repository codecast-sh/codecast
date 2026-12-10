// ct-108561: a session parked on a decision says so in its pinned state
// ("approve the fix-flow repairs card (sd-6172) and the card-upkeep card
// (sd-6169)"), and the person opens its page to approve. The page answers the
// decisions usePendingDecisionItems hands ThreadDecisionCard (ConversationView),
// so every open decision the state names must be among them, the session's own
// ask and one another session asked alike. Today only the session's own asks
// are, so the person reads the id, finds nothing to press, and moves on.
import { afterAll, expect, test } from "bun:test";
import React, { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../test-helpers/globals";
import { closeDomWindow } from "../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id=root></div></body></html>");
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../store/inboxStore");
const { usePendingDecisionItems, openAskCount } = await import("./useDecisionQueue");
const { MemoryRouter } = await import("react-router");
const { SessionCardView } = await import("../components/inbox/SessionCardView");
const { DEFAULT_IDENTITY_PREFS } = await import("../lib/sessionIdentity");

const before = useInboxStore.getState();
afterAll(() => {
  useInboxStore.setState(before, true);
  closeDomWindow(dom);
  restoreGlobals();
});

const ME = "u_jason";
const BLOCKED = "conv_card_upkeep"; // jx76kbg, blocked on the person's approvals
const OTHER = "conv_fix_flow"; // jx7f8gr, asked sd-6172
const SETTLED = "conv_settled"; // its state names sd-6000, already answered
const QUIET = "conv_quiet"; // names no decision and asked none

const decision = (id: string, shortId: string, conversationId: string, extra: Record<string, any> = {}) => ({
  _id: id, short_id: shortId, conversation_id: conversationId, session_id: conversationId,
  question: `Land ${shortId}?`, options: [{ label: "Approve merge" }, { label: "Revise" }, { label: "Drop" }],
  blocking: true, status: "pending", category: "review", created_at: 1, asked_user_ids: [ME], ...extra,
});

useInboxStore.setState({
  currentUser: { _id: ME, name: "Jason" },
  sessions: {
    [BLOCKED]: {
      _id: BLOCKED, session_id: BLOCKED, title: "Card upkeep", updated_at: 2,
      thread_state: "Card upkeep fixes wait on Jason's merge approval\nYou: approve the fix-flow repairs card (sd-6172) and the card-upkeep card (sd-6169)",
      thread_state_status: "blocked", thread_state_at: 2,
    },
    [OTHER]: { _id: OTHER, session_id: OTHER, title: "Fix flow repairs", updated_at: 2 },
    [SETTLED]: { _id: SETTLED, session_id: SETTLED, title: "Old review", updated_at: 2, thread_state: "Waiting on review\nYou: answer sd-6000", thread_state_status: "blocked" },
    [QUIET]: { _id: QUIET, session_id: QUIET, title: "Quiet", updated_at: 2, thread_state: "Refactor under way", thread_state_status: "working" },
  },
  sessionDecisions: {
    d6169: decision("d6169", "sd-6169", BLOCKED),
    d6172: decision("d6172", "sd-6172", OTHER),
    d9999: decision("d9999", "sd-9999", OTHER), // open, but the state does not name it
    d6000: decision("d6000", "sd-6000", OTHER, { status: "answered" }),
  },
} as any);

async function answerableOn(conversationId: string): Promise<string[]> {
  let keys: string[] = [];
  function Probe() {
    keys = usePendingDecisionItems(conversationId).map((i) => i.shortId ?? i.key);
    return null;
  }
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<Probe />));
  await act(async () => root.unmount());
  return keys.sort();
}

test("the session page offers every open decision its pinned state names, including one another session asked", async () => {
  // sd-6169 (its own ask) passes today; sd-6172 (asked by jx7f8gr) is the miss.
  expect(await answerableOn(BLOCKED)).toEqual(["sd-6169", "sd-6172"]);
});

test("a named decision already answered, or a state that names none, offers nothing on the page", async () => {
  expect(await answerableOn(SETTLED)).toEqual([]);
  expect(await answerableOn(QUIET)).toEqual([]);
});

test("the Needs you row offers the same open decisions in one press that opens the session", async () => {
  const st = useInboxStore.getState();
  expect(openAskCount(st, BLOCKED)).toBe(2); // sd-6169 (own) and sd-6172 (named)
  expect(openAskCount(st, OTHER)).toBe(2); // its own sd-6172 and sd-9999
  expect(openAskCount(st, SETTLED)).toBe(0);
  expect(openAskCount(st, QUIET)).toBe(0);

  const opened: string[] = [];
  const props: any = {
    isActive: false, now: 3, sessionLabel: "",
    chrome: { showModelBadge: false, showAgentIcon: true, showBranchPill: true, prefs: DEFAULT_IDENTITY_PREFS },
    liveness: { isLive: false, pendingSend: false, restarting: false, draft: "" },
    viewerId: ME, author: null, viewers: [], spawnedByTitle: null, anchorIdentity: null,
    onSelect: (s: any) => opened.push(s._id), onPin: () => {}, onClose: () => {},
  };
  const root = createRoot(document.getElementById("root")!);
  const draw = (id: string) => act(async () => root.render(
    <MemoryRouter><SessionCardView {...props} session={st.sessions[id]} openAsks={openAskCount(st, id)} /></MemoryRouter>,
  ));
  await draw(BLOCKED);
  const button = document.querySelector<HTMLButtonElement>("[data-sv-decide]");
  expect(button?.getAttribute("data-sv-decide")).toBe("2");
  await act(async () => button!.click());
  expect(opened).toEqual([BLOCKED]);

  await draw(SETTLED);
  expect(document.querySelector("[data-sv-decide]")).toBeNull();
  await draw(QUIET);
  expect(document.querySelector("[data-sv-decide]")).toBeNull();
  await act(async () => root.unmount());
});
