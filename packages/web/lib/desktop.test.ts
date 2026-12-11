import { test, expect, describe } from "bun:test";
import { directConversationId } from "./desktopHandoff";
import {
  buildDesktopDeepLink,
  parseDesktopDeepLinkPath,
  isHandoffEligiblePath,
  shouldAttemptHandoff,
  extractDeepLinkIntent,
  shouldApplyAutoDeepLink,
  planDeepLinkArrival,
  shareTokenInPath,
  shouldAttemptPreBootHandoff,
  conversationIdFromPath,
  isDesktopShell,
  HANDOFF_MIRROR_DEV,
  type HandoffContext,
  type PreBootHandoffContext,
  AGENT_TAB_KEY,
  AGENT_TAB_EVENT,
} from "./desktop";

// A context that passes every gate; each test overrides one field to prove that
// field is load-bearing.
const PASSING: HandoffContext = {
  isDesktop: false,
  initialized: true,
  hasUsedDesktop: true,
  preferBrowser: false,
  isTopWindow: true,
  foreground: true,
  host: "codecast.sh",
  freshNavigation: true,
  path: "/conversation/jx7c89",
  search: "",
  skippedUrl: null,
  agentDriven: false,
};

describe("buildDesktopDeepLink", () => {
  test("nests the route under the 'open' host", () => {
    expect(buildDesktopDeepLink("/conversation/jx7c89")).toBe("codecast://open/conversation/jx7c89");
  });

  test("preserves the query string", () => {
    expect(buildDesktopDeepLink("/tasks/ct-1?tab=files")).toBe("codecast://open/tasks/ct-1?tab=files");
  });

  test("tolerates a path missing its leading slash", () => {
    expect(buildDesktopDeepLink("plans/pl-9")).toBe("codecast://open/plans/pl-9");
  });
});

describe("parseDesktopDeepLinkPath", () => {
  test("round-trips a built link, keeping the full path", () => {
    const link = buildDesktopDeepLink("/conversation/jx7c89");
    expect(parseDesktopDeepLinkPath(link)).toBe("/conversation/jx7c89");
  });

  test("round-trips a link with a query string", () => {
    const link = buildDesktopDeepLink("/tasks/ct-1?tab=files");
    expect(parseDesktopDeepLinkPath(link)).toBe("/tasks/ct-1?tab=files");
  });

  // The bug the 'open' host guards against: a bare scheme parses the first
  // segment as the host. We still recover it rather than dropping it.
  test("recovers the legacy host-as-segment shape", () => {
    expect(parseDesktopDeepLinkPath("codecast://conversation/jx7c89")).toBe("/conversation/jx7c89");
  });

  test("handles a triple-slash (empty host) link", () => {
    expect(parseDesktopDeepLinkPath("codecast:///conversation/jx7c89")).toBe("/conversation/jx7c89");
  });

  test("returns null when there's no navigable path", () => {
    expect(parseDesktopDeepLinkPath("codecast://open")).toBeNull();
    expect(parseDesktopDeepLinkPath("codecast://open/")).toBeNull();
  });

  test("returns null for an unparseable url", () => {
    expect(parseDesktopDeepLinkPath("not a url")).toBeNull();
  });
});

describe("isHandoffEligiblePath", () => {
  test("allows content routes", () => {
    expect(isHandoffEligiblePath("/conversation/jx7c89")).toBe(true);
    expect(isHandoffEligiblePath("/tasks/ct-1")).toBe(true);
    expect(isHandoffEligiblePath("/repo/acme/demo")).toBe(true);
    expect(isHandoffEligiblePath("/routines")).toBe(true);
    expect(isHandoffEligiblePath("/inbox")).toBe(true);
  });

  test("blocks public profiles — a bare handle at the root is a public page, not an app route", () => {
    expect(isHandoffEligiblePath("/ashot")).toBe(false);
    expect(isHandoffEligiblePath("/some-handle")).toBe(false);
    expect(isHandoffEligiblePath("/ashot?tab=pins")).toBe(false);
    // The same single segments the tab shell owns stay app routes.
    expect(isHandoffEligiblePath("/tasks")).toBe(true);
    expect(isHandoffEligiblePath("/repo")).toBe(true);
    expect(isHandoffEligiblePath("/changes")).toBe(true);
  });

  test("blocks the marketing site — the root is the landing page, not an app route", () => {
    expect(isHandoffEligiblePath("/")).toBe(false);
    expect(isHandoffEligiblePath("/about")).toBe(false);
    expect(isHandoffEligiblePath("/pricing")).toBe(false);
    expect(isHandoffEligiblePath("/blog")).toBe(false);
    expect(isHandoffEligiblePath("/blog/an-inbox-for-your-agents")).toBe(false);
    expect(isHandoffEligiblePath("/documentation/triggers")).toBe(false);
    expect(isHandoffEligiblePath("/compare/cursor")).toBe(false);
    expect(isHandoffEligiblePath("/download")).toBe(false);
    expect(isHandoffEligiblePath("/download/mac")).toBe(false);
    expect(isHandoffEligiblePath("/setup/browser")).toBe(false);
    expect(isHandoffEligiblePath("/setup/computer?installed=1")).toBe(false);
  });

  test("blocks auth, share, artifact, palette and api routes", () => {
    expect(isHandoffEligiblePath("/login")).toBe(false);
    expect(isHandoffEligiblePath("/auth/callback")).toBe(false);
    expect(isHandoffEligiblePath("/oauth/github")).toBe(false);
    expect(isHandoffEligiblePath("/share/abc")).toBe(false);
    expect(isHandoffEligiblePath("/community")).toBe(false);
    expect(isHandoffEligiblePath("/community/abc")).toBe(false);
    expect(isHandoffEligiblePath("/a/wbYnhK4Qv9zw")).toBe(false);
    expect(isHandoffEligiblePath("/r")).toBe(false);
    expect(isHandoffEligiblePath("/r/union-ai/union-mobile/commits/HEAD")).toBe(false);
    expect(isHandoffEligiblePath("/r/acme/demo/commit/abc123")).toBe(false);
    expect(isHandoffEligiblePath("/palette")).toBe(false);
    expect(isHandoffEligiblePath("/api/x")).toBe(false);
  });
});

describe("shouldAttemptHandoff", () => {
  test("fires for a fresh deep link when the user owns the app", () => {
    expect(shouldAttemptHandoff(PASSING)).toBe(true);
  });

  test("never fires inside the desktop app itself", () => {
    expect(shouldAttemptHandoff({ ...PASSING, isDesktop: true })).toBe(false);
  });

  test("waits for synced prefs to load", () => {
    expect(shouldAttemptHandoff({ ...PASSING, initialized: false })).toBe(false);
  });

  test("requires that the user has used the desktop app", () => {
    expect(shouldAttemptHandoff({ ...PASSING, hasUsedDesktop: false })).toBe(false);
  });

  test("respects a remembered 'stay in browser' choice", () => {
    expect(shouldAttemptHandoff({ ...PASSING, preferBrowser: true })).toBe(false);
  });

  test("ignores non-top-level (iframe) windows", () => {
    expect(shouldAttemptHandoff({ ...PASSING, isTopWindow: false })).toBe(false);
  });

  test("stays inert in background / unfocused tabs (the agent-tab jump fix)", () => {
    expect(shouldAttemptHandoff({ ...PASSING, foreground: false })).toBe(false);
  });

  test("never fires in a tab an agent drives, foreground or not", () => {
    expect(shouldAttemptHandoff({ ...PASSING, agentDriven: true })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, agentDriven: true, foreground: false })).toBe(false);
  });

  test("fires only on the production host — never local dev (agent tabs live there) or foreign hosts", () => {
    expect(shouldAttemptHandoff({ ...PASSING, host: "codecast.sh" })).toBe(true);
    expect(shouldAttemptHandoff({ ...PASSING, host: "www.codecast.sh" })).toBe(true);
    expect(shouldAttemptHandoff({ ...PASSING, host: "local.codecast.sh" })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, host: "localhost:5173" })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, host: "127.0.0.1:5173" })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, host: "evil.example.com" })).toBe(false);
  });

  test("respects reload / back-forward (only fires on fresh navigation)", () => {
    expect(shouldAttemptHandoff({ ...PASSING, freshNavigation: false })).toBe(false);
  });

  test("skips auth/share/etc. paths", () => {
    expect(shouldAttemptHandoff({ ...PASSING, path: "/share/abc" })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, path: "/login" })).toBe(false);
  });

  test("skips the marketing root — visiting codecast.sh must not yank the desktop app", () => {
    expect(shouldAttemptHandoff({ ...PASSING, path: "/" })).toBe(false);
    expect(shouldAttemptHandoff({ ...PASSING, path: "/pricing" })).toBe(false);
  });

  test("skips oauth callbacks carrying code + state", () => {
    expect(shouldAttemptHandoff({ ...PASSING, path: "/", search: "?code=abc&state=xyz" })).toBe(false);
  });

  test("respects 'use the browser for this page', matched on the full url", () => {
    const c = { ...PASSING, path: "/conversation/jx7c89", search: "?m=5" };
    expect(shouldAttemptHandoff({ ...c, skippedUrl: "/conversation/jx7c89?m=5" })).toBe(false);
    // A different page in the same tab still hands off.
    expect(shouldAttemptHandoff({ ...c, skippedUrl: "/conversation/other" })).toBe(true);
  });
});

// The gate that runs inlined in <head>, before any app chunk is fetched. It
// reads a localStorage mirror of the two synced preferences because those don't
// exist yet — the whole point is that the app never boots.
describe("shouldAttemptPreBootHandoff", () => {
  const PRE: PreBootHandoffContext = {
    mirror: "1",
    isDesktopShell: false,
    isTopWindow: true,
    foreground: true,
    host: "codecast.sh",
    freshNavigation: true,
    path: "/conversation/jx7c89",
    search: "",
    skippedUrl: null,
    agentDriven: false,
  };

  test("fires when the mirror says this browser owns the app", () => {
    expect(shouldAttemptPreBootHandoff(PRE)).toBe(true);
  });

  test("never fires without a mirror — the React path handles the first visit", () => {
    expect(shouldAttemptPreBootHandoff({ ...PRE, mirror: null })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, mirror: "" })).toBe(false);
  });

  test("never fires inside the desktop app, which loads this same html", () => {
    expect(shouldAttemptPreBootHandoff({ ...PRE, isDesktopShell: true })).toBe(false);
  });

  test("the 'dev' mirror value opts a local host in, for verification only", () => {
    expect(shouldAttemptPreBootHandoff({ ...PRE, host: "local.codecast.sh" })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, host: "local.codecast.sh", mirror: HANDOFF_MIRROR_DEV })).toBe(true);
  });

  // Everything else is the full gate's business; spot-check that it is really
  // delegating rather than re-deciding.
  test("inherits the full gate's rules", () => {
    expect(shouldAttemptPreBootHandoff({ ...PRE, foreground: false })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, freshNavigation: false })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, isTopWindow: false })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, path: "/share/abc" })).toBe(false);
    // A guest's meeting page belongs to somebody with no account: never the app.
    expect(shouldAttemptPreBootHandoff({ ...PRE, path: "/meet/abc123def" })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, path: "/", search: "?code=a&state=b" })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, skippedUrl: "/conversation/jx7c89" })).toBe(false);
    expect(shouldAttemptPreBootHandoff({ ...PRE, agentDriven: true })).toBe(false);
  });
});

// Auto-handoff deep links carry a marker so the DESKTOP can apply policy: a
// machine-initiated handoff may not move the view while the user is actively
// working in the app (agent-driven Chrome tabs satisfy every browser-side
// gate — the "desktop randomly jumps to whatever the agent opened" bug).
describe("auto-handoff deep-link intent", () => {
  test("manual links carry no marker and parse as not-auto", () => {
    const url = buildDesktopDeepLink("/conversation/x");
    expect(url).toBe("codecast://open/conversation/x");
    expect(extractDeepLinkIntent("/conversation/x")).toEqual({ path: "/conversation/x", auto: false });
  });

  test("auto links round-trip the marker and strip it from the path", () => {
    const url = buildDesktopDeepLink("/conversation/x", { auto: true });
    const parsed = parseDesktopDeepLinkPath(url)!;
    expect(extractDeepLinkIntent(parsed)).toEqual({ path: "/conversation/x", auto: true });
  });

  test("the marker composes with existing query params and preserves them", () => {
    const url = buildDesktopDeepLink("/conversation/x?m=5", { auto: true });
    const parsed = parseDesktopDeepLinkPath(url)!;
    expect(extractDeepLinkIntent(parsed)).toEqual({ path: "/conversation/x?m=5", auto: true });
  });

  test("auto navigation applies only after the desktop has been quiet", () => {
    const now = 1_000_000;
    expect(shouldApplyAutoDeepLink(now, now - 5_000)).toBe(false);  // user mid-work
    expect(shouldApplyAutoDeepLink(now, now - 60_000)).toBe(true);  // idle desktop
  });
});

describe("planDeepLinkArrival", () => {
  const now = 1_000_000;
  const busy = now - 5_000;
  const idle = now - 60_000;
  const share = "/conversation/abc?share=tok";

  test("a clicked link navigates even while the user is mid-work", () => {
    const url = buildDesktopDeepLink("/conversation/abc");
    expect(planDeepLinkArrival(url, null, now, busy)).toEqual({ kind: "navigate", path: "/conversation/abc" });
  });

  test("an auto handoff navigates once the desktop has been quiet", () => {
    const url = buildDesktopDeepLink(share, { auto: true });
    expect(planDeepLinkArrival(url, null, now, idle)).toEqual({ kind: "navigate", path: share });
  });

  test("an auto handoff into a busy desktop is offered, with the share token intact", () => {
    const url = buildDesktopDeepLink(share, { auto: true });
    expect(planDeepLinkArrival(url, "other", now, busy)).toEqual({ kind: "offer", path: share });
  });

  test("an auto handoff to the conversation already on screen is ignored", () => {
    const url = buildDesktopDeepLink(share, { auto: true });
    expect(planDeepLinkArrival(url, "abc", now, busy)).toEqual({ kind: "ignore" });
  });

  test("a non-conversation page is offered while busy, never ignored", () => {
    const url = buildDesktopDeepLink("/tasks", { auto: true });
    expect(planDeepLinkArrival(url, "abc", now, busy)).toEqual({ kind: "offer", path: "/tasks" });
  });

  test("a link with nothing navigable is ignored", () => {
    expect(planDeepLinkArrival("codecast://open/", null, now, idle)).toEqual({ kind: "ignore" });
    expect(planDeepLinkArrival("not a url", null, now, idle)).toEqual({ kind: "ignore" });
  });
});

describe("shareTokenInPath", () => {
  test("reads the token a share link carries", () => {
    expect(shareTokenInPath("/conversation/abc?share=tok")).toBe("tok");
    expect(shareTokenInPath("/conversation/abc?m=5&share=tok")).toBe("tok");
  });

  test("a plain session link carries none", () => {
    expect(shareTokenInPath("/conversation/abc")).toBeNull();
    expect(shareTokenInPath("/conversation/abc?m=5")).toBeNull();
  });
});

describe("conversationIdFromPath", () => {
  test("extracts the id from a conversation path, dropping query and hash", () => {
    expect(conversationIdFromPath("/conversation/jx7abc123")).toBe("jx7abc123");
    expect(conversationIdFromPath("/conversation/jx7abc123?m=5")).toBe("jx7abc123");
    expect(conversationIdFromPath("/conversation/jx7abc123#msg-1")).toBe("jx7abc123");
  });

  test("returns null for non-conversation pages", () => {
    expect(conversationIdFromPath("/tasks/ct-1")).toBeNull();
    expect(conversationIdFromPath("/conversation/")).toBeNull();
    expect(conversationIdFromPath("/")).toBeNull();
  });
});

describe("directConversationId — the one spelling an in-place shortcut may take", () => {
  const id = "jx7etg8nap9wz7zt0npak20tax8f3k33";
  test("a bare path naming the full Convex id", () => {
    expect(directConversationId(`/conversation/${id}`)).toBe(id);
  });

  test("anything the route must resolve or interpret is not direct", () => {
    // The published-page chip linked /conversation/jx7etg8: the shell read the
    // short id as an id, selected nothing, and the inbox adopted its top session.
    expect(directConversationId("/conversation/jx7etg8")).toBeNull();
    expect(directConversationId("/conversation/3f2c9a1e-7b1d-4c55-9a0e-1c2d3e4f5a6b")).toBeNull();
    expect(directConversationId(`/conversation/${id}?share=tok`)).toBeNull();
    expect(directConversationId(`/conversation/${id}#msg-1`)).toBeNull();
    expect(directConversationId(`/conversation/${id}/diff`)).toBeNull();
    expect(directConversationId(`/inbox?s=${id}`)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Multi-window notification role. Outside the desktop shell this window is the
// only one (leader). Inside it, the shell pushes the role and answers whether a
// banner request was the one that showed — so a sound pairs with one banner.
// ---------------------------------------------------------------------------
import {
  getDesktopWindowRole,
  isNotificationLeader,
  installWindowRoleTracker,
  notifyNative,
  reportDesktopWindowState,
  isPeopleWindow,
  hasPeopleWindow,
  isCallPanelWindow,
  hasCallPanel,
  canPopOutCall,
  callPanelRoute,
  subscribeWindowRole,
  navigateMainWindow,
} from "./desktop";

describe("desktop window role", () => {
  test("defaults to leader with no shell", () => {
    expect(isNotificationLeader()).toBe(true);
    expect(getDesktopWindowRole()).toEqual({
      leader: true,
      appFocused: false,
      anyInCall: false,
      peopleWindow: false,
      callPanel: false,
      voiceWindow: false,
      facesOverlay: false,
      peopleWall: false,
      apps: null,
      app: null,
      shown: null,
    });
  });

  test("tracks the shell's pushes and reports state through the bridge", async () => {
    let roleCb: ((r: any) => void) | null = null;
    const reported: any[] = [];
    const shown: any[] = [];
    const g = globalThis as any;
    const prevWindow = g.window;
    const prevDocument = g.document;
    g.window = {
      __CODECAST_ELECTRON__: {
        onWindowRole: (cb: any) => { roleCb = cb; },
        reportWindowState: (s: any) => reported.push(s),
        showNotification: async (title: string, _body: string, data: any) => {
          shown.push({ title, data });
          return { shown: data.key === "first" };
        },
      },
    };
    g.document = { hasFocus: () => false };
    try {
      installWindowRoleTracker();
      expect(roleCb).not.toBeNull();
      // A surface that DRAWS the role (the pin, the "call is elsewhere" pill)
      // has to learn when it changes; the sound paths only ever ask.
      let woke = 0;
      const unsubscribe = subscribeWindowRole(() => { woke += 1; });
      roleCb!({ leader: false, appFocused: true, anyInCall: true, peopleWindow: true });
      expect(woke).toBe(1);
      expect(isNotificationLeader()).toBe(false);
      expect(getDesktopWindowRole().anyInCall).toBe(true);
      // A people window elsewhere: this window knows without being one.
      expect(getDesktopWindowRole().peopleWindow).toBe(true);
      expect(isPeopleWindow()).toBe(false);
      expect(hasPeopleWindow()).toBe(true);
      // The call panel reads the same way, and a shell that never mentions it
      // (an older build) means "no panel", never undefined.
      expect(getDesktopWindowRole().callPanel).toBe(false);
      expect(hasCallPanel()).toBe(false);
      roleCb!({ leader: false, appFocused: true, anyInCall: true, peopleWindow: true, callPanel: true });
      expect(hasCallPanel()).toBe(true);
      expect(isCallPanelWindow()).toBe(false);

      reportDesktopWindowState({ active: "/chat/a", open: [{ id: "t1", path: "/chat/a" }], inCall: false });
      expect(reported).toEqual([{ active: "/chat/a", open: [{ id: "t1", path: "/chat/a" }], inCall: false }]);

      // The shell decides who announced: the same key from two windows shows once.
      expect(await notifyNative("t", "b", { key: "first", route: "/chat/a?m=1" })).toBe(true);
      expect(await notifyNative("t", "b", { key: "dup", route: "/chat/a?m=1" })).toBe(false);
      // The route rides along, and a conversationId still becomes one.
      expect(shown[0].data.route).toBe("/chat/a?m=1");
      await notifyNative("t", "b", { conversationId: "c1", key: "first" });
      expect(shown[2].data.route).toBe("/conversation/c1");
      // The shell owns the focus rule now: it is the one process that sees
      // every window, so a focused tab still reports and lets it decide.
      g.document = { hasFocus: () => true };
      expect(await notifyNative("t", "b", { key: "first" })).toBe(true);
      expect(shown.length).toBe(4);

      // An unsubscribed watcher stops being woken — a window that closed its
      // pin must not keep a dead callback alive for the life of the process.
      unsubscribe();
      const before = woke;
      roleCb!({ leader: false, appFocused: true, anyInCall: false, peopleWindow: true });
      expect(woke).toBe(before);
    } finally {
      // Module state is shared with any later test: hand the role back.
      roleCb!({ leader: true, appFocused: false, anyInCall: false });
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});

// With no shell the tab applies the banner rules to itself: it is silent only
// while it BOTH has focus and shows what the banner is about (ct-49551).
describe("notifyNative in a browser", () => {
  const g = globalThis as any;

  function browserRig(focused: boolean) {
    const built: any[] = [];
    const prev = { window: g.window, document: g.document, Notification: g.Notification };
    g.window = { focus: () => {}, location: { href: "" } };
    g.document = { hasFocus: () => focused };
    g.Notification = class {
      static permission = "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, opts: any) { built.push({ title, ...opts }); }
    };
    return { built, restore: () => Object.assign(g, prev) };
  }

  test("a focused tab silences the conversation it shows and banners the rest", async () => {
    const { built, restore } = browserRig(true);
    try {
      reportDesktopWindowState({ active: "/conversation/br1", open: [], inCall: false });
      // The conversation on screen: the toast and the bell already say it.
      expect(await notifyNative("t", "b", { conversationId: "br1", kind: "session_idle" })).toBe(false);
      expect(built.length).toBe(0);
      // Any other conversation still gets its banner.
      expect(await notifyNative("t", "b", { conversationId: "br2", kind: "session_idle" })).toBe(true);
      expect(built[0].body).toBe("b");
      // ...and a ring goes up even over the conversation on screen.
      expect(await notifyNative("ring", "b", { conversationId: "br1", force: true })).toBe(true);
    } finally {
      restore();
    }
  });

  test("a request answered during the burst grace never goes up", async () => {
    const { built, restore } = browserRig(false);
    try {
      let pending = true;
      const shown = notifyNative("t", "b", { conversationId: "br5", kind: "permission_request", key: "row-5" }, { due: () => pending });
      // The person answers while the gate holds the banner.
      pending = false;
      expect(await shown).toBe(false);
      expect(built.length).toBe(0);
      expect(await notifyNative("t", "b", { conversationId: "br6", kind: "permission_request", key: "row-6" }, { due: () => true })).toBe(true);
      expect(built.length).toBe(1);
    } finally {
      restore();
    }
  });

  test("an unfocused tab banners the conversation it shows, once per burst", async () => {
    const { built, restore } = browserRig(false);
    try {
      reportDesktopWindowState({ active: "/conversation/br3", open: [], inCall: false });
      expect(await notifyNative("t", "b", { conversationId: "br3", kind: "session_idle" })).toBe(true);
      // A second state change for that conversation is the same episode.
      expect(await notifyNative("t", "b", { conversationId: "br3", kind: "session_error" })).toBe(false);
      expect(built.length).toBe(1);
    } finally {
      restore();
    }
  });
});

describe("navigateMainWindow", () => {
  const g = globalThis as any;

  test("hands the path to the shell, which raises the main window", () => {
    const sent: string[] = [];
    const prev = g.window;
    g.window = { __CODECAST_ELECTRON__: { paletteNavigate: (p: string) => sent.push(p) } };
    try {
      expect(navigateMainWindow("/chat/c1")).toBe(true);
      expect(sent).toEqual(["/chat/c1"]);
    } finally {
      g.window = prev;
    }
  });

  test("in a browser popup, moves the opener and raises it", () => {
    const prev = g.window;
    const opener: any = { closed: false, location: { href: "/inbox" }, focused: 0 };
    opener.focus = () => { opener.focused += 1; };
    g.window = { opener };
    try {
      expect(navigateMainWindow("/chat/c1")).toBe(true);
      expect(opener.location.href).toBe("/chat/c1");
      expect(opener.focused).toBe(1);
    } finally {
      g.window = prev;
    }
  });

  test("reports failure with no other window, so the caller can move itself", () => {
    const prev = g.window;
    try {
      g.window = { opener: null };
      expect(navigateMainWindow("/chat/c1")).toBe(false);
      // An opener the user already closed is not a window either.
      g.window = { opener: { closed: true } };
      expect(navigateMainWindow("/chat/c1")).toBe(false);
    } finally {
      g.window = prev;
    }
  });

  test("a cross-origin opener is refused, not thrown at the caller", () => {
    const prev = g.window;
    g.window = {
      opener: {
        closed: false,
        get location() { throw new Error("cross-origin"); },
      },
    };
    try {
      expect(navigateMainWindow("/chat/c1")).toBe(false);
    } finally {
      g.window = prev;
    }
  });
});

// ---------------------------------------------------------------------------
// The input tracker keeps TWO clocks and they must not merge. Presence asks
// "is a person here" and must count a trackpad scrolling a conversation; auto
// handoff asks "may I move the view" and must not be blocked for ever by a
// resting hand nudging the mouse. One clock served both, so a reader who did
// not click for INPUT_ACTIVE_MS (3 min) went idle to their whole team while
// visibly using the app.
// ---------------------------------------------------------------------------
import {
  installDesktopInputTracker,
  getLastDesktopInputAt,
  getLastDesktopActivityAt,
  getIdleMs,
} from "./desktop";

describe("desktop input vs activity", () => {
  test("a wheel or a moved pointer is activity but not input", async () => {
    const g = globalThis as any;
    const prevWindow = g.window;
    const prevDocument = g.document;
    const handlers: Record<string, () => void> = {};
    g.window = {
      addEventListener: (type: string, fn: () => void) => { handlers[type] = fn; },
      removeEventListener: () => {},
    };
    g.document = { ...(prevDocument ?? {}) };
    try {
      installDesktopInputTracker();
      expect(Object.keys(handlers).sort()).toEqual(["keydown", "pointerdown", "pointermove", "wheel"]);

      // Scroll first and never click: the case that used to read as idle.
      // Nothing has been committed, so the handoff clock must stay at zero
      // while presence already knows a person is here.
      expect(getLastDesktopInputAt()).toBe(0);
      handlers.wheel();
      expect(getLastDesktopActivityAt()).toBeGreaterThan(0);
      expect(getLastDesktopInputAt()).toBe(0);
      expect(await getIdleMs(0)).toBeLessThan(5_000);

      handlers.pointermove();
      expect(getLastDesktopInputAt()).toBe(0);

      // A click commits, and moves both.
      handlers.pointerdown();
      const clickedAt = getLastDesktopInputAt();
      expect(clickedAt).toBeGreaterThan(0);
      expect(getLastDesktopActivityAt()).toBe(clickedAt);
    } finally {
      g.window = prevWindow;
      g.document = prevDocument;
    }
  });
});


describe("the call panel's route", () => {
  test("carries the room, and only the state that is actually on", () => {
    // A room key is not a path segment — every kind of them carries colons —
    // so it rides the query string, encoded.
    expect(callPanelRoute("dm:kd764ed:kd777yp")).toBe(
      "/call-panel?room=dm%3Akd764ed%3Akd777yp",
    );
    // Absent flags mean absent state. The panel reads "mic=1" and nothing
    // else as "unmuted", so an omitted flag can never be misread as on.
    expect(callPanelRoute("session:abc", { mic: true })).toBe(
      "/call-panel?room=session%3Aabc&mic=1",
    );
    expect(callPanelRoute("session:abc", { mic: true, camera: true, scribe: true })).toBe(
      "/call-panel?room=session%3Aabc&mic=1&cam=1&scribe=1",
    );
    expect(callPanelRoute("session:abc", { mic: false, camera: false, scribe: false })).toBe(
      "/call-panel?room=session%3Aabc",
    );
  });

  test("a browser is offered no popout at all", () => {
    const g = globalThis as any;
    const prev = g.window;
    // No shell: this is a plain browser tab. Every other popout in the app
    // degrades to window.open here; a call refuses to, so the CONTROL has to
    // be absent rather than the fallback silent.
    g.window = {};
    try {
      expect(canPopOutCall()).toBe(false);
      expect(isCallPanelWindow()).toBe(false);
      expect(hasCallPanel()).toBe(false);
    } finally {
      g.window = prev;
    }
  });

  test("the panel itself is not offered its own popout", () => {
    const g = globalThis as any;
    const prev = g.window;
    g.window = { __CODECAST_ELECTRON__: { isCallPanelWindow: true } };
    try {
      expect(isCallPanelWindow()).toBe(true);
      // It already IS the window, so there is no gesture to make.
      expect(canPopOutCall()).toBe(false);
      // And it answers "a panel exists" for itself, before any shell push.
      expect(hasCallPanel()).toBe(true);
    } finally {
      g.window = prev;
    }
  });

  test("a desktop window that is not the panel is offered it", () => {
    const g = globalThis as any;
    const prev = g.window;
    g.window = { __CODECAST_ELECTRON__: { platform: "darwin" } };
    try {
      expect(canPopOutCall()).toBe(true);
    } finally {
      g.window = prev;
    }
  });
});

// The bridge is the one thing that can go missing inside the app: 1.1.100's
// preload threw before exposing it, and every surface that asked "am I in the
// desktop?" with that global answered "no" — which sent window.open, and with
// it the people window, out to Chrome. This asks the user agent instead.
describe("isDesktopShell", () => {
  const realNav = globalThis.navigator;
  const setUserAgent = (ua: string) =>
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: ua }, configurable: true });
  const restore = () =>
    Object.defineProperty(globalThis, "navigator", { value: realNav, configurable: true, writable: true });

  test("sees the shell through a dead preload", () => {
    setUserAgent("Mozilla/5.0 (Macintosh) Codecast/1.1.100 Chrome/140 Electron/38.0.0 Safari/537.36");
    try {
      expect((globalThis as any).window?.__CODECAST_ELECTRON__).toBeUndefined();
      expect(isDesktopShell()).toBe(true);
    } finally {
      restore();
    }
  });

  test("a plain browser is still a browser", () => {
    setUserAgent("Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36");
    try {
      expect(isDesktopShell()).toBe(false);
    } finally {
      restore();
    }
  });
});

// ---------------------------------------------------------------------------
// The pre-boot runner, end to end under jsdom: the gate reads the mirror and the
// tab's focus, and either takes the boot over, holds it for a background tab, or
// lets it proceed. The app entry only ever calls bootAfterHandoffGate.
// ---------------------------------------------------------------------------
import { beforeAll, afterAll, beforeEach, afterEach, mock } from "bun:test";
import { JSDOM, VirtualConsole } from "jsdom";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  preBootVerdict,
  runPreBootHandoff,
  bootAfterHandoffGate,
  showHandoffScreen,
  armForegroundHandoff,
  ARM_WINDOW_MS,
  HANDOFF_MIRROR_KEY,
  HANDOFF_SKIP_KEY,
  HANDOFF_PERSIST_KEY,
} from "./desktop";
import { afterDocumentParsed } from "./desktopHandoff";

import { closeDomWindow } from "../test-helpers/domGlobals";
// Starting the codecast:// navigation stops the parser. The pre-boot gate runs
// from the top of <head>, so a launch while the document was still loading
// left the handoff screen at the end of <body> unparsed: a blank tab.
describe("afterDocumentParsed", () => {
  const g = globalThis as Record<string, unknown>;
  let saved: PropertyDescriptor | undefined;
  let dom: JSDOM;
  let readyState = "loading";

  beforeEach(() => {
    saved = Object.getOwnPropertyDescriptor(g, "document");
    dom = new JSDOM("<!doctype html><html><head></head><body></body></html>");
    readyState = "loading";
    Object.defineProperty(dom.window.document, "readyState", { get: () => readyState, configurable: true });
    Object.defineProperty(g, "document", { value: dom.window.document, configurable: true, writable: true });
  });

  afterEach(() => {
    if (saved) Object.defineProperty(g, "document", saved);
    else delete g.document;
    closeDomWindow(dom);
  });

  const fire = () => dom.window.document.dispatchEvent(new dom.window.Event("readystatechange"));

  test("waits while the document is still loading, then runs once", async () => {
    const launch = mock(() => {});
    afterDocumentParsed(launch);
    await new Promise((r) => setTimeout(r, 5));
    expect(launch).not.toHaveBeenCalled();
    readyState = "interactive";
    fire();
    expect(launch).toHaveBeenCalledTimes(1);
    readyState = "complete";
    fire();
    expect(launch).toHaveBeenCalledTimes(1);
  });

  test("runs on the next task when the document is already parsed", async () => {
    readyState = "interactive";
    const launch = mock(() => {});
    afterDocumentParsed(launch);
    expect(launch).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 5));
    expect(launch).toHaveBeenCalledTimes(1);
  });
});

describe("preBootVerdict", () => {
  const PRE: PreBootHandoffContext = {
    mirror: "1",
    isDesktopShell: false,
    isTopWindow: true,
    foreground: true,
    host: "codecast.sh",
    freshNavigation: true,
    path: "/conversation/jx7c89",
    search: "",
    skippedUrl: null,
    agentDriven: false,
  };

  test("hands off a foreground tab that passes the gate", () => {
    expect(preBootVerdict(PRE)).toBe("handoff");
  });

  test("holds a background tab whose only blocker is focus — it hands off once looked at", () => {
    expect(preBootVerdict({ ...PRE, foreground: false })).toBe("hold");
  });

  test("an agent's tab boots at once — never held, never handed off", () => {
    expect(preBootVerdict({ ...PRE, agentDriven: true })).toBe("boot");
    expect(preBootVerdict({ ...PRE, agentDriven: true, foreground: false })).toBe("boot");
  });

  test("boots when any permanent blocker applies, foreground or not", () => {
    expect(preBootVerdict({ ...PRE, mirror: null })).toBe("boot");
    expect(preBootVerdict({ ...PRE, mirror: null, foreground: false })).toBe("boot");
    expect(preBootVerdict({ ...PRE, path: "/share/abc", foreground: false })).toBe("boot");
    expect(preBootVerdict({ ...PRE, isDesktopShell: true })).toBe("boot");
  });

  test("the marketing root boots — never handed off, never held for later", () => {
    expect(preBootVerdict({ ...PRE, path: "/" })).toBe("boot");
    expect(preBootVerdict({ ...PRE, path: "/", foreground: false })).toBe("boot");
    expect(preBootVerdict({ ...PRE, path: "/pricing" })).toBe("boot");
  });
});

describe("runPreBootHandoff + bootAfterHandoffGate (jsdom)", () => {
  const g = globalThis as Record<string, unknown>;
  const saved: Record<string, PropertyDescriptor | undefined> = {};
  const GLOBALS = ["window", "document", "localStorage", "sessionStorage", "navigator"];
  let dom: JSDOM;
  let focused = true;
  const realNow = Date.now;

  // The screen markup the gate reveals, straight from the shell so the test
  // fails if an action attribute is renamed on one side only.
  const shellBody = () => {
    const html = readFileSync(join(import.meta.dir, "..", "index.html"), "utf8");
    return html.slice(html.indexOf('<div id="cc-handoff">'), html.indexOf("<script type=\"module\""));
  };

  beforeAll(() => {
    for (const k of GLOBALS) saved[k] = Object.getOwnPropertyDescriptor(g, k);
  });

  beforeEach(() => {
    focused = true;
    dom = new JSDOM(`<!doctype html><html><head></head><body>${shellBody()}</body></html>`, {
      url: "https://codecast.sh/conversation/jx7c89?m=5",
      // Swallow jsdom's "not implemented: navigation" for the codecast:// link.
      virtualConsole: new VirtualConsole(),
      // Otherwise document.visibilityState is "prerender" and no tab is ever foreground.
      pretendToBeVisual: true,
    });
    const w = dom.window;
    Object.defineProperty(w.document, "hasFocus", { value: () => focused, configurable: true });
    for (const [k, v] of Object.entries({
      window: w,
      document: w.document,
      localStorage: w.localStorage,
      sessionStorage: w.sessionStorage,
      navigator: w.navigator,
    })) {
      Object.defineProperty(g, k, { value: v, configurable: true, writable: true });
    }
    w.localStorage.clear();
    w.sessionStorage.clear();
  });

  afterEach(async () => {
    Date.now = realNow;
    // Lapse any armed hold so its timer doesn't outlive the test, let the
    // takeover's zero-delay deep link fire while the globals still exist, then
    // drop the window — bun runs every file in one process.
    Date.now = () => realNow() + ARM_WINDOW_MS + 1;
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    Date.now = realNow;
    await new Promise((r) => setTimeout(r, 5));
    closeDomWindow(dom);
  });

  afterAll(() => {
    for (const k of GLOBALS) {
      if (saved[k]) Object.defineProperty(g, k, saved[k]!);
      else delete g[k];
    }
  });

  const screenShown = () => dom.window.document.documentElement.hasAttribute("data-cc-handoff");
  const preloads = () => dom.window.document.querySelectorAll('link[rel="modulepreload"]').length;

  test("no mirror: boots at once and injects the app preload hints", () => {
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js", "/assets/vendor.js"]);
    bootAfterHandoffGate(boot);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(preloads()).toBe(2);
    expect(screenShown()).toBe(false);
  });

  test("share pages preload the share graph instead of the app", () => {
    dom.reconfigure({ url: "https://codecast.sh/share/message/tok" });
    runPreBootHandoff(["/assets/boot.js"], ["/assets/share.js"]);
    const hrefs = Array.from(dom.window.document.querySelectorAll('link[rel="modulepreload"]')).map((l) =>
      l.getAttribute("href"),
    );
    expect(hrefs).toEqual(["/assets/share.js"]);
  });

  test("foreground tab with the mirror: takes the boot over, fetches nothing, shows the screen", () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);
    expect(boot).not.toHaveBeenCalled();
    expect(preloads()).toBe(0);
    expect(screenShown()).toBe(true);
  });

  test("background tab with the mirror: holds the boot, then hands off when looked at", async () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    focused = false;
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);
    await Promise.resolve();
    expect(boot).not.toHaveBeenCalled();
    expect(preloads()).toBe(0);
    expect(screenShown()).toBe(false);

    focused = true;
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    await Promise.resolve();
    expect(screenShown()).toBe(true);
    expect(boot).not.toHaveBeenCalled();
    expect(preloads()).toBe(0);
  });

  test("a held tab that is looked at only after the arm window boots normally", async () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    focused = false;
    const boot = mock(() => {});
    const t0 = realNow();
    Date.now = () => t0;
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);

    Date.now = () => t0 + ARM_WINDOW_MS + 1;
    focused = true;
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    await Promise.resolve();
    await Promise.resolve();
    expect(screenShown()).toBe(false);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(preloads()).toBe(1);
  });

  test("a held tab hands off only on a genuine foreground activation", async () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    focused = false;
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);
    // visibilitychange without OS focus (e.g. the tab is shown in a background window)
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
    await Promise.resolve();
    expect(screenShown()).toBe(false);
    expect(boot).not.toHaveBeenCalled();
  });

  test("a tab stamped by its driver before the first script boots at once, mirror or not", () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    dom.window.sessionStorage.setItem(AGENT_TAB_KEY, "1");
    focused = false;
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);
    expect(boot).toHaveBeenCalledTimes(1);
    expect(preloads()).toBe(1);
    expect(screenShown()).toBe(false);
  });

  test("a held tab boots the moment its driver announces itself, and no later focus hands it off", async () => {
    dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
    focused = false;
    const boot = mock(() => {});
    runPreBootHandoff(["/assets/boot.js"]);
    bootAfterHandoffGate(boot);
    expect(boot).not.toHaveBeenCalled();
    expect(preloads()).toBe(0);
    // The driver attached after the head parsed: it stamps the tab and fires
    // the event (packages/cli/src/browser/observe.ts agentTabStampSource).
    dom.window.sessionStorage.setItem(AGENT_TAB_KEY, "1");
    dom.window.document.dispatchEvent(new dom.window.Event(AGENT_TAB_EVENT));
    await Promise.resolve();
    expect(boot).toHaveBeenCalledTimes(1);
    expect(preloads()).toBe(1);
    expect(screenShown()).toBe(false);
    // The human glances at the agent's tab inside the arm window.
    focused = true;
    dom.window.dispatchEvent(new dom.window.Event("focus"));
    await Promise.resolve();
    expect(screenShown()).toBe(false);
    expect(boot).toHaveBeenCalledTimes(1);
  });

  test("a stale-page guard: the entry boots when no gate ran at all", () => {
    const boot = mock(() => {});
    bootAfterHandoffGate(boot);
    expect(boot).toHaveBeenCalledTimes(1);
  });

  describe("the screen's actions", () => {
    const click = (action: string) => {
      const el = dom.window.document.querySelector(`[data-cc-handoff-action="${action}"]`)!;
      expect(el).not.toBeNull();
      el.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    };

    test("close: closes the tab; a refused close reveals the keyboard hint with the platform modifier", () => {
      const close = mock(() => {});
      dom.window.close = close;
      Object.defineProperty(dom.window.navigator, "platform", { value: "MacIntel", configurable: true });
      showHandoffScreen({ booted: true });
      click("close");
      expect(close).toHaveBeenCalledTimes(1);
      const root = dom.window.document.documentElement;
      expect(root.hasAttribute("data-cc-handoff-kept")).toBe(true);
      expect(dom.window.document.querySelector("[data-cc-handoff-modifier]")!.textContent).toBe("⌘");
    });

    test("browser (booted): remembers the page for this tab and hides the screen", () => {
      showHandoffScreen({ booted: true });
      click("browser");
      expect(screenShown()).toBe(false);
      expect(dom.window.sessionStorage.getItem(HANDOFF_SKIP_KEY)).toBe("/conversation/jx7c89?m=5");
    });

    test("always (booted): clears the mirror and persists through the app", () => {
      dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
      const onAlways = mock(() => {});
      showHandoffScreen({ booted: true, onAlways });
      click("always");
      expect(onAlways).toHaveBeenCalledTimes(1);
      expect(dom.window.localStorage.getItem(HANDOFF_MIRROR_KEY)).toBeNull();
      expect(dom.window.sessionStorage.getItem(HANDOFF_PERSIST_KEY)).toBeNull();
      expect(screenShown()).toBe(false);
    });

    test("always (pre-boot): parks the opt-out for the app that boots next", () => {
      dom.window.localStorage.setItem(HANDOFF_MIRROR_KEY, "1");
      showHandoffScreen({ booted: false });
      click("always");
      expect(dom.window.localStorage.getItem(HANDOFF_MIRROR_KEY)).toBeNull();
      expect(dom.window.sessionStorage.getItem(HANDOFF_PERSIST_KEY)).toBe("1");
      expect(dom.window.sessionStorage.getItem(HANDOFF_SKIP_KEY)).toBe("/conversation/jx7c89?m=5");
    });

    test("the primary action is Close this tab, Open in browser is secondary", () => {
      const actions = Array.from(dom.window.document.querySelectorAll("#cc-handoff .actions button")).map((b) => [
        b.className,
        b.getAttribute("data-cc-handoff-action"),
      ]);
      expect(actions).toEqual([
        ["primary", "close"],
        ["secondary", "browser"],
        ["tertiary", "retry"],
      ]);
    });
  });

  describe("armForegroundHandoff", () => {
    test("retries on focus until the attempt succeeds, then disarms", () => {
      let ok = false;
      const attempt = mock(() => ok);
      const teardown = armForegroundHandoff(attempt);
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      expect(attempt).toHaveBeenCalledTimes(1);
      ok = true;
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      expect(attempt).toHaveBeenCalledTimes(2);
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      expect(attempt).toHaveBeenCalledTimes(2);
      teardown();
    });

    test("an activation after the arm window lapses the arming instead of attempting", () => {
      const t0 = realNow();
      Date.now = () => t0;
      const attempt = mock(() => true);
      const onLapse = mock(() => {});
      armForegroundHandoff(attempt, onLapse);
      Date.now = () => t0 + ARM_WINDOW_MS + 1;
      dom.window.dispatchEvent(new dom.window.Event("focus"));
      expect(attempt).not.toHaveBeenCalled();
      expect(onLapse).toHaveBeenCalledTimes(1);
      Date.now = realNow;
    });
  });
});

// The stamp is a three-way contract: the gate reads one key and one event,
// and every driver — the CLI recorder (which the engine's init script and the
// resident host reuse) and the extension's overlay script — must write those
// exact names before any page script. The extension is plain JS with no
// import from the CLI, so the names are pinned by text.
describe("agent-tab stamp contract", () => {
  const cliDir = join(import.meta.dir, "..", "..", "cli", "src", "browser");
  const extDir = join(import.meta.dir, "..", "..", "browser-extension");

  test("the CLI recorder (shared by the engine init script) exports the gate's names", () => {
    const recorder = readFileSync(join(cliDir, "observe.ts"), "utf8");
    expect(recorder).toContain(`export const AGENT_TAB_KEY = ${JSON.stringify(AGENT_TAB_KEY)};`);
    expect(recorder).toContain(`export const AGENT_TAB_EVENT = ${JSON.stringify(AGENT_TAB_EVENT)};`);
  });

  test("the extension's overlay script writes the same key and fires the same event", () => {
    const extension = readFileSync(join(extDir, "background.js"), "utf8");
    expect(extension).toContain(`sessionStorage.setItem(${JSON.stringify(AGENT_TAB_KEY)}, "1")`);
    expect(extension).toContain(`document.dispatchEvent(new Event(${JSON.stringify(AGENT_TAB_EVENT)}))`);
  });
});

// The gate only helps if it ships: the plugin that inlines it was once
// committed without being registered, and every handoff paid for a full boot.
describe("handoffBoot plugin registration", () => {
  test("vite.config.ts registers handoffBootPlugin", () => {
    const cfg = readFileSync(join(import.meta.dir, "..", "vite.config.ts"), "utf8");
    expect(cfg).toMatch(/handoffBootPlugin\(\)/);
  });
});

// Android Chrome rejects `new Notification(...)` outright ("Illegal
// constructor. Use ServiceWorkerRegistration.showNotification() instead.")
// even with permission granted, so the banner must go through the service
// worker registration there (ct-108893).
describe("notifyNative on Android Chrome", () => {
  const g = globalThis as any;

  test("a granted tab whose browser rejects the constructor still shows the banner through the service worker", async () => {
    const shown: any[] = [];
    const registration = {
      showNotification: async (title: string, opts: any) => { shown.push({ title, ...opts }); },
    };
    const serviceWorker = {
      controller: {},
      ready: Promise.resolve(registration),
      getRegistration: async () => registration,
    };
    const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const prev = { window: g.window, document: g.document, Notification: g.Notification };
    g.window = { focus: () => {}, location: { href: "" }, navigator: { serviceWorker } };
    g.document = { hasFocus: () => false };
    Object.defineProperty(globalThis, "navigator", { value: { serviceWorker }, configurable: true, writable: true });
    g.Notification = class {
      static permission = "granted";
      constructor() {
        throw new TypeError("Failed to construct 'Notification': Illegal constructor. Use ServiceWorkerRegistration.showNotification() instead.");
      }
    };
    try {
      const result = await notifyNative("Agent waiting", "needs your answer", { conversationId: "android1", kind: "permission_request", key: "android-1" })
        .catch((err: unknown) => `threw: ${(err as Error).message}`);
      expect(result).toBe(true);
      expect(shown.length).toBe(1);
      expect(shown[0].title).toBe("Agent waiting");
      expect(shown[0].body).toBe("needs your answer");
    } finally {
      Object.assign(g, prev);
      if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    }
  });
});
