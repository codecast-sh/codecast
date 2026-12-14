import assert from "node:assert/strict";
import { test } from "bun:test";
import { formatHuddleDigest } from "@codecast/shared/contracts";
import { replaceGlobals } from "../../test-helpers/globals";
import { offlineConvexClient } from "../../test-helpers/offlineConvex";
import type { ChatMessageView } from "./chatTypes";

// ct-111069: a huddle digest in chat is about one call. Clicking its summary
// text, the biggest thing in the row, must lead to that call, not only the
// small dim "transcript" and "call page" links under it. A person clicked the
// summary about 25 times in 30 seconds and nothing happened (rp-39009).
test("clicking a call summary's text opens the call", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  // Whatever way the fix navigates (a link, router push, history), record it.
  const visited: string[] = [];
  const push = dom.window.history.pushState.bind(dom.window.history);
  dom.window.history.pushState = (s: unknown, t: string, url?: string | URL | null) => {
    if (url != null) visited.push(String(url));
    return push(s, t, url);
  };
  const open = dom.window.open;
  dom.window.open = ((url?: string | URL) => { if (url != null) visited.push(String(url)); return null; }) as typeof dom.window.open;
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { ConvexProvider } = await import("convex/react");
  const { ChatMessage } = await import("./ChatMessage");
  // Chat renders inside the tab shell, which always has a tab showing it;
  // without one the app's in-app open falls back to a full page load, which
  // jsdom cannot perform or record.
  const { useInboxStore } = await import("../../store/inboxStore");
  useInboxStore.getState().openTab({ path: "/chat/c1", title: "Chat", makeActive: true });
  const summary = "Cam and Ashot Petrosian discussed rolling out the market agent system, starting with low-stakes markets.";
  const message: ChatMessageView = {
    id: "digest1",
    author: { id: "u1", name: "Cam" },
    content: formatHuddleDigest({
      title: "Market agents",
      startedAt: Date.UTC(2026, 11, 10, 17, 48),
      endedAt: Date.UTC(2026, 11, 10, 18, 0),
      speakers: ["Cam", "Ashot Petrosian"],
      summary,
      summaryStatus: "done",
      actionItems: [],
    }),
    createdAt: Date.UTC(2026, 11, 10, 18, 0),
    call: { transcriptId: "tr123" },
  };
  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () => root.render(
      <ConvexProvider client={offlineConvexClient()}>
        <ChatMessage message={message} channelId="c1" now={message.createdAt} />
      </ConvexProvider>,
    ));
    const para = [...document.querySelectorAll(".ch-msg-body p")].find((p) => p.textContent?.includes("low-stakes markets"));
    assert.ok(para, "the summary paragraph rendered");
    const link = para!.closest<HTMLAnchorElement>("a[href]");
    await React.act(async () => {
      para!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    // A link around the text counts however it navigates (app Link cancels
    // the native click and routes itself).
    const viaLink = !!link && link.getAttribute("href")!.includes("tr123");
    const viaNav = visited.some((u) => u.includes("tr123")) || dom.window.location.href.includes("tr123");
    assert.ok(
      viaLink || viaNav,
      `clicking the call summary text went nowhere: no link to the call around it, no navigation (visited: ${JSON.stringify(visited)}, location: ${dom.window.location.href})`,
    );
    // A control inside the row keeps its own click: the transcript toggle
    // opens the transcript in place and does not leave for the call page.
    const before = visited.length;
    const toggle = [...document.querySelectorAll(".ch-msg-body button")].find((b) => b.textContent?.includes("transcript"));
    assert.ok(toggle, "the transcript toggle rendered");
    await React.act(async () => {
      toggle!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(visited.length, before, `the transcript toggle navigated: ${JSON.stringify(visited.slice(before))}`);
  } finally {
    await React.act(async () => root.unmount());
    dom.window.open = open;
    restore();
  }
}, 120_000);
