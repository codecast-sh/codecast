import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useInboxStore, type AppTab } from "../inboxStore";
import { findLeaf } from "../stageSplit";
import { declareViewNav } from "../viewNav";

// Every write that moves the window's current session goes through
// commitCurrentSession. A focused split pane draws its OWN session, not that
// pointer, so each mover must decide what the pane does: an open follows into
// the pane, or the move happens where nothing shows it and the person keeps
// typing into the session the pane still draws. That is how a fork made in a
// pane sent the next message to its parent (Dec 15): injectSession moved the
// pointer and nothing else. A new mover fails here until it is classified.
const MOVERS: Record<string, "opens" | "leaves the pane"> = {
  navigateToSession: "opens", // a link, a notification, a fork chip
  injectSession: "opens", // a row opened by id: the palette, a fork
  setCurrentSession: "leaves the pane", // selection (e464bd50b)
  evictFocusOutsideOrderInDraft: "leaves the pane", // the view leaving a closed session
};

function moversInSource(): string[] {
  const lines = readFileSync(join(import.meta.dir, "../inboxStore.ts"), "utf8").split("\n");
  const found = new Set<string>();
  lines.forEach((line, i) => {
    const t = line.trimStart();
    if (!line.includes("commitCurrentSession(") || t.startsWith("function") || t.startsWith("//")) return;
    for (let j = i; j >= 0; j--) {
      const m = lines[j].match(/^ {2}(\w+): (?:action|sync|asyncAction)\(/) ?? lines[j].match(/^(?:export )?function (\w+)/);
      if (m) { found.add(m[1]); return; }
    }
  });
  return [...found].sort();
}

describe("what moves the current session decides what a focused pane does", () => {
  it("every caller of commitCurrentSession is classified", () => {
    expect(moversInSource()).toEqual(Object.keys(MOVERS).sort());
  });

  const A = "jx7aaaa0nvbf8jnk1234567890abcdef";
  const B = "jx7bbbb0nvbf8jnk1234567890abcdef";
  const X = "jx7xxxx0nvbf8jnk1234567890abcdef";
  const row = (id: string) => ({ _id: id, session_id: `s-${id}`, updated_at: Date.now(), agent_type: "claude_code", message_count: 1, is_idle: true, has_pending: false });
  const opens: Record<string, () => void> = {
    navigateToSession: () => useInboxStore.getState().navigateToSession(B),
    injectSession: () => useInboxStore.getState().injectSession(row(B) as any),
  };

  for (const [name, open] of Object.entries(opens)) {
    it(`${name} shows its session in the focused pane`, () => {
      expect(MOVERS[name]).toBe("opens");
      declareViewNav("gesture");
      useInboxStore.setState({
        sessions: { [A]: row(A), [B]: row(B), [X]: row(X) },
        currentSessionId: X,
        viewingDismissedId: null,
        pendingNavigateId: null,
        tabs: [{
          id: "t1", title: "", createdAt: 0, path: `/conversation/${A}`, focusedLeafId: "pane",
          layout: { type: "split", id: "root", dir: "row", sizes: [50, 50], children: [
            { type: "leaf", id: "pri", path: "/priorities", pinned: true },
            { type: "leaf", id: "pane", path: `/conversation/${A}` },
          ] },
        } as AppTab],
        activeTabId: "t1",
      } as any);
      open();
      const tab = useInboxStore.getState().tabs[0];
      expect(useInboxStore.getState().currentSessionId).toBe(B);
      expect(findLeaf(tab.layout!, "pane")!.path).toBe(`/conversation/${B}`);
    });
  }
  it("every opener has a behaviour check above", () => {
    expect(Object.keys(opens).sort()).toEqual(Object.entries(MOVERS).filter(([, v]) => v === "opens").map(([k]) => k).sort());
  });
});
