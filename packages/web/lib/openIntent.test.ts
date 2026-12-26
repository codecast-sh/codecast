import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { useInboxStore } from "@/store/inboxStore";
import { leavesOf } from "@/store/stageSplit";
// The split target is served by the stage, which registers itself on load.
import "@/lib/stage";
import {
  beginClickIntent,
  divertNavigation,
  divertSessionOpen,
  endClickIntent,
  inAppPath,
  installOpenIntent,
  isPrewarmTab,
  openTargetForClick,
  pendingOpenTarget,
} from "./openIntent";

const inboxTab = { id: "tab_1", title: "Inbox", path: "/inbox", createdAt: 1 };
const flush = () => new Promise<void>((r) => queueMicrotask(r));

describe("openTargetForClick", () => {
  it("maps the browser's tab gestures", () => {
    expect(openTargetForClick({ button: 0 })).toBeNull();
    expect(openTargetForClick({ button: 0, metaKey: true })).toBe("tab");
    expect(openTargetForClick({ button: 0, ctrlKey: true })).toBe("tab");
    expect(openTargetForClick({ button: 1 })).toBe("tab");
    expect(openTargetForClick({ button: 0, metaKey: true, shiftKey: true })).toBe("window");
    // Shift alone opens a new pane; Option, alone or with anything, is
    // nobody's gesture.
    expect(openTargetForClick({ button: 0, shiftKey: true })).toBe("split");
    expect(openTargetForClick({ button: 0, altKey: true })).toBeNull();
    expect(openTargetForClick({ button: 0, metaKey: true, altKey: true })).toBeNull();
    expect(openTargetForClick({ button: 0, shiftKey: true, altKey: true })).toBeNull();
    expect(openTargetForClick({ button: 1, altKey: true })).toBeNull();
    expect(openTargetForClick({ button: 2, metaKey: true })).toBeNull();
  });
});

describe("divertNavigation", () => {
  const realWindow = (globalThis as any).window;
  let opened: string[];

  beforeEach(() => {
    // A fresh copy per test: the split tests write a layout onto the tab, and
    // the shared fixture object carried it into the next test.
    useInboxStore.setState({ tabs: [{ ...inboxTab }], activeTabId: inboxTab.id });
    opened = [];
    (globalThis as any).window = {
      location: { pathname: "/inbox", search: "", origin: "https://codecast.sh", href: "https://codecast.sh/inbox" },
      history: { pushState() {}, replaceState() {} },
      open: (url: string) => { opened.push(url); },
    };
  });

  afterEach(() => {
    endClickIntent();
    if (realWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = realWindow;
  });

  it("is a no-op for a plain click", () => {
    expect(pendingOpenTarget()).toBeNull();
    expect(divertNavigation("/tasks/ct-1")).toBe(false);
    expect(useInboxStore.getState().tabs).toHaveLength(1);
  });

  it("opens a Cmd-click's path in a background, prewarmed tab", async () => {
    beginClickIntent("tab");
    expect(divertNavigation("/tasks/ct-1")).toBe(true);
    await flush();
    const { tabs, activeTabId } = useInboxStore.getState();
    expect(tabs).toHaveLength(2);
    expect(tabs[1].path).toBe("/tasks/ct-1");
    expect(activeTabId).toBe(inboxTab.id); // background: the view stays put
    expect(isPrewarmTab(tabs[1].id)).toBe(true);
  });

  it("claims the intent once: a second navigation in the same click stands down", async () => {
    beginClickIntent("tab");
    expect(divertNavigation("/tasks/ct-1")).toBe(true);
    // e.g. handleLeaveAndOpenSession: navigateToSession(id) then router.push("/inbox")
    expect(divertNavigation("/inbox")).toBe(true);
    await flush();
    expect(useInboxStore.getState().tabs).toHaveLength(2);
  });

  it("a replace never claims the intent but stands down once a sibling did", async () => {
    beginClickIntent("tab");
    expect(divertNavigation("/tasks?view=board", { openable: false })).toBe(false);
    expect(divertNavigation("/tasks/ct-1")).toBe(true);
    expect(divertNavigation("/tasks", { openable: false })).toBe(true);
    await flush();
    expect(useInboxStore.getState().tabs.map((t) => t.path)).toEqual(["/inbox", "/tasks/ct-1"]);
  });

  it("holds a session tab on the inbox deep-link form, with its session id", async () => {
    beginClickIntent("tab");
    expect(divertNavigation("/conversation/jx7abc00nvbf8jnk1234567890abcdef")).toBe(true);
    await flush();
    const tab = useInboxStore.getState().tabs[1];
    expect(tab.path).toBe("/inbox?s=jx7abc00nvbf8jnk1234567890abcdef");
    expect(tab.sessionId).toBe("jx7abc00nvbf8jnk1234567890abcdef");
  });

  it("Cmd-Shift opens a window (browser tab where there is no desktop bridge)", async () => {
    beginClickIntent("window");
    expect(divertSessionOpen("jx7abc", { messageId: "m1" })).toBe(true);
    await flush();
    expect(useInboxStore.getState().tabs).toHaveLength(1);
    expect(opened).toEqual(["/conversation/jx7abc#msg-m1"]);
  });

  it("Shift-click opens the path in a new pane, which takes focus", async () => {
    (globalThis as any).window.innerWidth = 1400;
    beginClickIntent("split");
    expect(divertNavigation("/tasks/ct-1")).toBe(true);
    await flush();
    const { tabs } = useInboxStore.getState();
    expect(tabs).toHaveLength(1); // no new tab: the view split instead
    const leaves = tabs[0].layout ? leavesOf(tabs[0].layout) : [];
    expect(leaves.map((l) => l.path)).toEqual(["/inbox", "/tasks/ct-1"]);
    // Focus follows what opened.
    expect(tabs[0].focusedLeafId).toBe(leaves[1].id);
  });

  it("a session link splits in as the conversation itself, not an inbox around it", async () => {
    (globalThis as any).window.innerWidth = 1400;
    beginClickIntent("split");
    expect(divertSessionOpen("jx7abc")).toBe(true);
    await flush();
    const layout = useInboxStore.getState().tabs[0].layout;
    expect(layout && leavesOf(layout).map((l) => l.path)).toEqual(["/inbox", "/conversation/jx7abc"]);
  });

  it("Shift-click on a stage too narrow to split navigates the tab instead", async () => {
    (globalThis as any).window.innerWidth = 800;
    beginClickIntent("split");
    expect(divertNavigation("/tasks/ct-1")).toBe(true);
    await flush();
    const { tabs } = useInboxStore.getState();
    expect(tabs).toHaveLength(1);
    expect(tabs[0].layout).toBeUndefined();
    expect(tabs[0].path).toBe("/tasks/ct-1");
  });

  it("clears on the next macrotask even when nothing claimed it", async () => {
    beginClickIntent("tab");
    await new Promise((r) => setTimeout(r, 1));
    expect(pendingOpenTarget()).toBeNull();
    expect(divertNavigation("/tasks")).toBe(false);
  });
});

describe("capture listener", () => {
  const realWindow = (globalThis as any).window;
  let onClick: ((e: any) => void) | null;
  let uninstall: () => void;

  beforeEach(() => {
    onClick = null;
    (globalThis as any).window = {
      addEventListener: (type: string, fn: (e: any) => void, capture?: boolean) => { if (type === "click" && capture) onClick = fn; },
      removeEventListener() {},
    };
    uninstall = installOpenIntent();
  });

  afterEach(() => {
    uninstall();
    endClickIntent();
    if (realWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = realWindow;
  });

  // Owns: whether the click lands inside a [data-owns-modifier-click] subtree.
  const shiftClick = (owns: boolean) => onClick!({
    button: 0,
    shiftKey: true,
    target: { closest: (sel: string) => (sel === "[data-owns-modifier-click]" && owns ? {} : null) },
    preventDefault() {},
  });

  it("arms a new pane for a Shift-click on an ordinary row", () => {
    shiftClick(false);
    expect(pendingOpenTarget()).toBe("split");
  });

  it("leaves a Shift-click inside a subtree that owns it unarmed", () => {
    // A label chip's modifier click is its own; the focus move that follows
    // must navigate in place, not open a pane.
    shiftClick(true);
    expect(pendingOpenTarget()).toBeNull();
    expect(divertSessionOpen("s_top")).toBe(false);
  });

  it("stops an Option-click on an in-app link, which the browser would download, and arms nothing", () => {
    let prevented = false;
    const anchor = { getAttribute: (k: string) => (k === "href" ? "/tasks/ct-1" : null), target: "", hasAttribute: () => false };
    onClick!({
      button: 0,
      altKey: true,
      target: { closest: (sel: string) => (sel === "a[href]" ? anchor : null) },
      preventDefault() { prevented = true; },
    });
    expect(prevented).toBe(true);
    expect(pendingOpenTarget()).toBeNull();
  });
});

describe("filter chips own their modifier clicks", () => {
  it("a Shift-click on a chip filters and disarms the new-pane intent", async () => {
    const { clickProjectChip } = await import("../store/chipFilterClicks");
    beginClickIntent("split");
    clickProjectChip("codecast", null, false, true);
    expect(pendingOpenTarget()).toBeNull();
    expect(divertSessionOpen("s_top")).toBe(false);
  });
});

describe("inAppPath", () => {
  it("keeps app routes in the app and leaves the rest outside", () => {
    // Notification deep links are mostly relative app routes.
    expect(inAppPath("/decisions/sd-12")).toBe("/decisions/sd-12");
    expect(inAppPath("/vault?s=sc-4")).toBe("/vault?s=sc-4");
    expect(inAppPath("https://codecast.sh/conversation/jx7abc?share=t#msg-1")).toBe("/conversation/jx7abc?share=t#msg-1");
    // Public pages outside the shell and other sites stay real links.
    expect(inAppPath("https://codecast.sh/")).toBeNull();
    expect(inAppPath("https://example.com/tasks/ct-1")).toBeNull();
    expect(inAppPath("//example.com/x")).toBeNull();
    expect(inAppPath(undefined)).toBeNull();
  });
});
