// ct-112274: a session link carrying a share token (`?share=`) must still open
// from the local cache for a signed-in viewer who already holds the session,
// instead of waiting on resolveConversation. Here the server never answers,
// so only the cached path can reach the inbox.
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import * as React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The report: from SOURCE ("Day balancer popover changes"), a link to LINKED
// ("Sidebar classification audit") carrying ?share=.
const SOURCE = "jx75tq0d94y98e14gmdekf100d8m46kr";
const LINKED = "jx79znxgm0wvftsd7aesad1njn8kvavg";
// A teammate's session this viewer reached through its share link.
const THEIRS = "jx7abcdefghjkmnpqrstvwxyz0123456";
let SESSION = SOURCE;
const ME = "user_me";
let search = "";
let replaced: string[] = [];
const router = { replace: (url: string) => { replaced.push(url); }, push: (url: string) => { replaced.push(url); } };

const nav = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nav,
  useParams: () => ({ id: SESSION }),
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => router,
  usePathname: () => `/conversation/${SESSION}`,
}));
// Every token the page redeems, through the store's redeemShareToken action.
let redeemed: string[] = [];
const platform = await import("@platform/auth/web");
mock.module("@platform/auth/web", () => ({ ...platform, useAuthGate: () => "children" }));
const nothrow = await import("../../../hooks/useQueryNoThrow");
// The server's answer to resolveConversation: none until a test gives one.
let answer: any;
mock.module("../../../hooks/useQueryNoThrow", () => ({ ...nothrow, useQueryNoThrow: () => ({ data: answer, error: undefined, retry: () => {} }) }));
const layout = await import("../../../components/DashboardLayout");
mock.module("../../../components/DashboardLayout", () => ({ ...layout, DashboardLayout: ({ children }: any) => <div>{children}</div> }));
const placeholder = await import("../../../components/ConversationPlaceholder");
mock.module("../../../components/ConversationPlaceholder", () => ({ ...placeholder, ConversationPlaceholder: () => <div data-testid="skeleton" /> }));

const { default: ConversationPage } = await import("./ConversationPageClient");
const { useInboxStore } = await import("../../../store/inboxStore");
const { getShareTokenScope } = await import("../../../lib/shareTokenScope");
const { messageLink } = await import("../../../lib/conversationFormat");
const { getNavLog } = await import("../../../store/viewNav");

let root: Root;
const render = () => act(async () => { root.render(<ConversationPage />); });

beforeEach(() => {
  document.body.innerHTML = "<div id='root'></div>";
  root = createRoot(document.getElementById("root")!);
  replaced = [];
  redeemed = [];
  answer = undefined;
  SESSION = SOURCE;
  useInboxStore.setState({
    redeemShareToken: async (token: string) => { redeemed.push(token); },
    currentUser: { _id: ME } as any,
    sessions: {
      ...useInboxStore.getState().sessions,
      [SOURCE]: { _id: SOURCE, user_id: ME, title: "Day balancer popover changes" } as any,
      [LINKED]: { _id: LINKED, user_id: ME, title: "Sidebar classification audit" } as any,
      [THEIRS]: { _id: THEIRS, user_id: "user_teammate", owner_user_id: "user_teammate", title: "Teammate's session" } as any,
    },
  } as any);
});
afterEach(async () => { await act(async () => root.unmount()); });
afterAll(() => closeDomWindow(dom));

describe("a cached session opened from a link", () => {
  test("without a share token it goes straight to the inbox from the cache", async () => {
    search = "";
    await render();
    expect(replaced).toEqual([`/inbox?s=${SESSION}`]);
  });

  test("a thread outside the inbox window goes in from the row this device saved", async () => {
    SESSION = "jx71zw3xsy2gp9fsvtjnhm8k418jeh8t";
    search = "";
    const conversations = { [SESSION]: { _id: SESSION, user_id: ME, session_id: "uuid", title: "Old thread", started_at: 1, message_count: 214, is_own: true } };
    useInboxStore.setState({ conversations: { [SESSION]: { _id: SESSION, is_own: true } } } as any);
    await render();
    expect(replaced).toEqual([]); // whose it is, and nothing else: the server is asked
    await act(async () => useInboxStore.setState({ conversations } as any));
    expect(replaced).toEqual([`/inbox?s=${SESSION}`]);
  });

  test("a short id waits for the server, which may name a session other than the one cached", async () => {
    // Another of my sessions shares LINKED's short id; this store lacks it, and the server ranks it first.
    const newer = LINKED.slice(0, 7) + "0".repeat(25);
    SESSION = LINKED.slice(0, 7);
    search = "";
    await render();
    expect(replaced).toEqual([]);
    expect(document.querySelector("[data-testid=skeleton]")).not.toBeNull();
    answer = { access_level: "owner", conversation_id: newer };
    await render();
    expect(replaced).toEqual([`/inbox?s=${newer}`]);
  });

  test("with a share token it still goes straight to the inbox from the cache (ct-112274)", async () => {
    search = "?share=tok_abc";
    await render();
    // On the base this holds the skeleton until the server answers, which here is never.
    expect(replaced).toEqual([`/inbox?s=${SESSION}`]);
    // My own session: the token is not what lets me read it, so nothing is redeemed.
    expect(redeemed).toEqual([]);
  });

  test("someone else's cached session opens from the cache and redeems the token in the background", async () => {
    SESSION = THEIRS;
    search = "?share=tok_rotated";
    await render();
    // Not held on the redemption: the redirect is on the first render.
    expect(replaced).toEqual([`/inbox?s=${THEIRS}`]);
    // A rotated link renews the stored redemption, as RedeemThenRedirect does uncached.
    expect(redeemed).toEqual(["tok_rotated"]);
  });

  test("the presented token stays with the session, so its copied links still carry it", async () => {
    SESSION = LINKED;
    search = "?share=tok_linked";
    await render();
    expect(getShareTokenScope(LINKED)).toBe("tok_linked");
    // Copy link (ConversationView.copyConversationLink) builds /share/<token> from this scope.
    expect(messageLink(LINKED, "msg1")).toContain(`/conversation/${LINKED}?share=tok_linked`);
  });

  test("following the link from SOURCE to LINKED twice in a row lands on LINKED both times", async () => {
    useInboxStore.getState().navigateToSession(SOURCE);
    expect(useInboxStore.getState().currentSessionId).toBe(SOURCE);
    for (const visit of [1, 2]) {
      SESSION = LINKED;
      search = "?share=tok_linked";
      replaced = [];
      await render();
      expect({ visit, replaced, current: useInboxStore.getState().currentSessionId }).toEqual({ visit, replaced: [`/inbox?s=${LINKED}`], current: LINKED });
      // The nav log's last word on the visible session is LINKED, and nothing was blocked.
      const sessionMoves = getNavLog().filter((e) => e.field === "currentSessionId");
      expect(sessionMoves.at(-1)?.to).toBe(LINKED);
      expect(sessionMoves.filter((e) => e.blocked)).toEqual([]);
      // Back on SOURCE before the second click, the way the person was.
      await act(async () => root.unmount());
      root = createRoot(document.getElementById("root")!);
      useInboxStore.getState().navigateToSession(SOURCE);
      expect(useInboxStore.getState().currentSessionId).toBe(SOURCE);
    }
  });
});
