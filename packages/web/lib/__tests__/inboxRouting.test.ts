import { describe, expect, it } from "bun:test";
import { isInboxRoute, isInboxSessionView, pageOwnsRailHighlight, railPointerOnNavigate, resolveSessionSelectKind, sessionListActiveIdOf } from "../inboxRouting";

// The rail keeps this one row visible whatever its membership, so it must be
// the session on stage and nothing else: a teammate's shared session stayed in
// the rail after its viewer went to the home feed or another page.
describe("sessionListActiveIdOf", () => {
  const attended = { currentSessionId: "teammate", viewingDismissedId: null, sidePanelSessionId: null };
  it("is the attended session while the inbox shows it", () => {
    expect(sessionListActiveIdOf({ ...attended, showMySessions: false }, "/inbox")).toBe("teammate");
  });
  it("is nothing while the inbox shows its home feed", () => {
    expect(sessionListActiveIdOf({ ...attended, showMySessions: true }, "/inbox")).toBeNull();
  });
  it("is nothing on a page with no conversation on stage", () => {
    expect(sessionListActiveIdOf(attended, "/tasks")).toBeNull();
  });
  it("is the URL's session on a conversation page", () => {
    expect(sessionListActiveIdOf({ ...attended, showMySessions: true }, "/conversation/other")).toBe("other");
  });
});

describe("inboxRouting", () => {
  it("detects real inbox routes", () => {
    expect(isInboxRoute("/inbox")).toBe(true);
    expect(isInboxRoute("/inbox/team")).toBe(true);
    expect(isInboxRoute("/conversation/abc")).toBe(false);
  });

  it("keeps inbox-backed conversation views separate from real inbox routes", () => {
    expect(isInboxRoute("/conversation/abc")).toBe(false);
    expect(isInboxSessionView("/conversation/abc", "inbox")).toBe(true);
    expect(isInboxSessionView("/conversation/abc", "sessions")).toBe(false);
  });
});

// The decision queue writes the rail pointer itself; the layout's
// leave-the-inbox carry-over must not overwrite it (it did: the queue's effect
// commits first, the layout's default landed on top, and the rail highlighted
// the inbox's conversation instead of the question).
describe("pageOwnsRailHighlight", () => {
  it("is the Decisions page, and nothing else", () => {
    expect(pageOwnsRailHighlight("/decisions")).toBe(true);
    expect(pageOwnsRailHighlight("/decisions/sd-4")).toBe(false);
    expect(pageOwnsRailHighlight("/inbox")).toBe(false);
    expect(pageOwnsRailHighlight("/tasks")).toBe(false);
    expect(pageOwnsRailHighlight("/conversation/abc")).toBe(false);
    expect(pageOwnsRailHighlight(null)).toBe(false);
    expect(pageOwnsRailHighlight(undefined)).toBe(false);
  });
});

// Regression: opening /tasks (or any page with no conversation on the stage)
// left a session row lit in the rail, because leaving the inbox copied the
// attended conversation into the rail pointer and leaving a conversation page
// copied the session you had just left. A lit row reads as "this session is
// open" when nothing is.
describe("railPointerOnNavigate", () => {
  it("clears the pointer on pages that show no conversation", () => {
    expect(railPointerOnNavigate("/tasks")).toBe("clear");
    expect(railPointerOnNavigate("/docs")).toBe("clear");
    expect(railPointerOnNavigate("/plans")).toBe("clear");
    expect(railPointerOnNavigate("/org")).toBe("clear");
  });

  it("keeps it where the surface highlights its own pointer", () => {
    expect(railPointerOnNavigate("/inbox")).toBe("keep");
    expect(railPointerOnNavigate("/conversation/abc")).toBe("keep");
    expect(railPointerOnNavigate("/conversation/abc", "inbox")).toBe("keep");
  });

  it("leaves the Decisions page alone: its stepper publishes the pointer itself", () => {
    expect(railPointerOnNavigate("/decisions")).toBe("keep");
  });
});

describe("resolveSessionSelectKind", () => {
  it("promotes to the stage (leave) on plain pages with no working surface", () => {
    expect(resolveSessionSelectKind({
      isOnSettingsPage: false, isOnInboxPage: false,
    })).toBe("leave");
  });

  // A working page (tasks/docs/plans) is no different: a click takes the
  // conversation to the stage. Side by side is a drag, never a click.
  it("leaves the page on a working surface too", () => {
    expect(resolveSessionSelectKind({
      isOnSettingsPage: false, isOnInboxPage: false,
    })).toBe("leave");
  });

  it("selects in place on the inbox", () => {
    expect(resolveSessionSelectKind({
      isOnSettingsPage: false, isOnInboxPage: true,
    })).toBe("inboxInPlace");
  });

  // Regression: in Settings the tab-aware pathname reports the carried "/inbox"
  // tab, so isOnInboxPage is spuriously true. Settings must still win and leave
  // the page — otherwise clicking a session selects in place and you stay stuck
  // in Settings (the reported bug).
  it("leaves Settings even when isOnInboxPage is spuriously true", () => {
    expect(resolveSessionSelectKind({
      isOnSettingsPage: true, isOnInboxPage: true,
    })).toBe("leave");
  });
});
