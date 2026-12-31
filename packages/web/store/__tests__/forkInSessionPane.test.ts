import { beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore, type AppTab } from "../inboxStore";
import { findLeaf, holdsPin, stubPaneSession } from "../stageSplit";
import { declareViewNav } from "../viewNav";
import { beginLocalFork } from "../beginLocalFork";
import { forkSessionAsAgent } from "../../lib/sessionAgentActions";
import { stageLeafSession } from "../../lib/stage";

// A fork opens where it was made. Dec 15: Jason forked a session he was
// reading in a split-stage pane while the window's current session was
// another one. The fork moved only that pointer, which no pane showed; the
// pane kept the parent, whose transcript is the fork's to the message, so the
// next message he typed "into the fork" went to the parent and closed it.

const P = "jx7pppp0nvbf8jnk1234567890abcdef"; // the session the pane shows
const X = "jx7xxxx0nvbf8jnk1234567890abcdef"; // the window's current session
const REAL = "jx7ffff0nvbf8jnk1234567890abcdef"; // the fork's server id

const state = () => useInboxStore.getState();
const activeTab = () => state().tabs.find((t) => t.id === state().activeTabId)!;
const row = (id: string) => ({ _id: id, session_id: `s-${id}`, title: "Popover", updated_at: Date.now(), agent_type: "claude_code", message_count: 2, is_idle: true, has_pending: false });

/** What a stage leaf draws, as StageSplitView and QueuePageClient decide it:
 *  a session pane its own session (a local stub while the store holds it); an
 *  inbox pane the window's current session while focused, else its own `?s=`. */
function drawn(leafId: string): string | null {
  const tab = activeTab();
  const path = findLeaf(tab.layout!, leafId)!.path;
  const own = stageLeafSession(path)?.sessionId;
  if (own) return own;
  const stub = stubPaneSession(path);
  if (stub) return state().sessions[stub] ? stub : null;
  const [page, query] = path.split("?");
  if (page !== "/inbox") return null;
  return tab.focusedLeafId === leafId ? state().currentSessionId : new URLSearchParams(query ?? "").get("s");
}
const paneLeaf = () => findLeaf(activeTab().layout!, "pane")!;
const shownInPane = () => drawn("pane");

let resolveCreate: (id: string) => void = () => {};
function split(other: { path: string; pinned?: boolean }) {
  declareViewNav("gesture");
  useInboxStore.setState({
    sessions: { [P]: row(P), [X]: row(X) },
    conversations: {},
    messages: {},
    pendingSessionCreates: {},
    optimisticForkChildren: [],
    currentSessionId: X,
    viewingDismissedId: null,
    pendingNavigateId: null,
    currentUser: { _id: "user_fork", name: "Jason" } as any,
    convCommand: (() => new Promise((resolve) => { resolveCreate = (id) => resolve({ conversation_id: id }); })) as any,
    tabs: [{
      id: "t1",
      title: "Popover",
      path: `/conversation/${P}`,
      createdAt: 0,
      layout: { type: "split", id: "root", dir: "row", sizes: [50, 50], children: [
        { type: "leaf", id: "other", ...other },
        { type: "leaf", id: "pane", path: `/conversation/${P}` },
      ] },
      focusedLeafId: "pane",
    } as AppTab],
    activeTabId: "t1",
  } as any);
}

const parent = {
  _id: P,
  title: "Popover",
  agent_type: "claude_code",
  project_path: "/tmp/p",
  messages: [
    { _id: "m1", message_uuid: "u1", role: "user", content: "hi", timestamp: 1 },
    { _id: "m2", message_uuid: "u2", role: "assistant", content: "OK", timestamp: 2 },
  ],
};

const settle = () => new Promise((r) => setTimeout(r, 0));

describe("a fork made in a focused session pane opens in that pane", () => {
  beforeEach(() => { resolveCreate = () => {}; });

  for (const [layout, other] of [
    ["beside a pinned page", { path: "/priorities", pinned: true }],
    // An inbox pane draws the window's current session; it must not take the
    // fork away from the pane the person forked in.
    ["beside an inbox pane", { path: `/inbox?s=${X}` }],
  ] as const) {
    it(layout, async () => {
      split(other);
      const fork = beginLocalFork(parent, "u2", { currentUser: state().currentUser, hasMoreAbove: false })!;
      // The pane shows the fork from the first frame, as the window's view.
      expect(shownInPane()).toBe(fork.forkSessionId);
      expect(state().currentSessionId).toBe(fork.forkSessionId);
      expect(activeTab().path).toBe(findLeaf(activeTab().layout!, "pane")!.path);
      // It stays a session pane, and the other pane still draws what it did.
      expect(paneLeaf().path.startsWith("/conversation/")).toBe(true);
      expect(findLeaf(activeTab().layout!, "other")!.path).toBe(other.path);
      expect(drawn("other")).toBe(other.path.startsWith("/inbox") ? X : null);

      // The server create lands: the pane follows the stub to its real id.
      resolveCreate(REAL);
      await fork.ready;
      await settle();
      expect(shownInPane()).toBe(REAL);
      expect(paneLeaf().path).toBe(`/conversation/${REAL}`);
      expect(state().currentSessionId).toBe(REAL);
      expect(activeTab().path).toBe(paneLeaf().path);
      expect(drawn("other")).toBe(other.path.startsWith("/inbox") ? X : null);
    });
  }

  it("a move to another agent opens its fork in the pane too", async () => {
    split({ path: "/priorities", pinned: true });
    const fork = forkSessionAsAgent(row(P) as any, "codex");
    expect(shownInPane()).toBe(fork.sessionId);
    resolveCreate(REAL);
    await fork.ready;
    await settle();
    expect(shownInPane()).toBe(REAL);
  });

  // A pin says what is opened from elsewhere goes beside the pane; a fork is
  // made inside it, so it still takes the pane.
  it("a pinned session pane takes its own fork, and its pin holds", async () => {
    split({ path: "/priorities" });
    state().stageSetLeafPinned("pane", true);
    const fork = beginLocalFork(parent, "u2", { currentUser: state().currentUser, hasMoreAbove: false })!;
    expect(shownInPane()).toBe(fork.forkSessionId);
    expect(holdsPin(paneLeaf())).toBe(true);
    resolveCreate(REAL);
    await fork.ready;
    await settle();
    expect(shownInPane()).toBe(REAL);
    expect(holdsPin(paneLeaf())).toBe(true);
  });

  // The line codecast wrote on the parent (which account a fork runs on) is the parent's:
  // the server copy leaves it out, so the stub must not show it either.
  it("the stub does not seed the parent's session notice", () => {
    split({ path: "/priorities", pinned: true });
    const withNotice = {
      ...parent,
      messages: [
        parent.messages[0],
        { _id: "n1", message_uuid: `codecast-notice:fork:${P}`, role: "system", content: "This fork runs on this machine's default account.", timestamp: 2 },
        parent.messages[1],
      ],
    };
    const fork = beginLocalFork(withNotice, "u2", { currentUser: state().currentUser, hasMoreAbove: false })!;
    const seeded = (state().messages[fork.forkSessionId] ?? []).map((m: any) => m.message_uuid);
    expect(seeded).toEqual(["u1", "u2"]);
    expect(state().conversations[fork.forkSessionId]?.message_count ?? state().sessions[fork.forkSessionId]?.message_count).toBe(2);
  });

  // A fork whose create fails leaves the pane on the parent, as before it.
  for (const [how, start] of [
    ["a fork", () => beginLocalFork(parent, "u2", { currentUser: state().currentUser, hasMoreAbove: false })!.ready],
    ["a move to another agent", () => forkSessionAsAgent(row(P) as any, "codex").ready],
  ] as const) {
    it(`${how} that fails gives the pane back to the parent`, async () => {
      split({ path: `/inbox?s=${X}` });
      useInboxStore.setState({ convCommand: (() => Promise.reject(new Error("boom"))) as any } as any);
      await start().catch(() => {});
      await settle();
      expect(shownInPane()).toBe(P);
      expect(paneLeaf().path).toBe(`/conversation/${P}`);
      expect(activeTab().path).toBe(paneLeaf().path);
      expect(state().currentSessionId).toBe(P);
      expect(drawn("other")).toBe(X);
    });
  }

  // A surface that reports a fork's failure in its own words (the phone's alert) asks the error whether the
  // dispatch failure line already said it, so onError gets the error itself beside its message.
  it("hands the failed fork's error to onError", async () => {
    const boom = new Error("boom");
    useInboxStore.setState({ convCommand: (() => Promise.reject(boom)) as any } as any);
    const seen: Array<[string, unknown]> = [];
    await beginLocalFork(parent, "u2", { currentUser: state().currentUser, hasMoreAbove: false, onError: (m, e) => seen.push([m, e]) })!.ready.catch(() => {});
    await settle();
    expect(seen).toEqual([["boom", boom]]);
  });
});
