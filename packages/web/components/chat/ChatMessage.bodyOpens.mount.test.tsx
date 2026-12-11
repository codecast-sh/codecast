import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

// ct-101355: readers click the TEXT of a message a session posted, expecting
// it to open that session, and nothing happens. The author name in the header
// is the only route today, and a grouped follow-up has no header at all.
//
// "Opens" is judged the way a reader meets it, whatever the fix uses: the
// router moved to the session's conversation, or the click landed inside a
// link to it that the browser would follow (not default-prevented).

const SESSION_ID = "jx7sess0000000000000000000000001";
const sessionAuthor: ChatMessageView["author"] = {
  id: "u1",
  name: "Set up the new change rule",
  session: { id: SESSION_ID, agentType: "claude_code", via: "Jason" },
};

async function clickBodyText(message: ChatMessageView, grouped: boolean) {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
  const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
  const React = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { MemoryRouter, useLocation } = await import("react-router");
  const { ChatMessage } = await import("./ChatMessage");

  const paths: string[] = [];
  function Probe() {
    const loc = useLocation();
    paths.push(loc.pathname);
    return null;
  }
  const followedLinks: string[] = [];
  const onDocClick = (e: Event) => {
    const a = (e.target as Element | null)?.closest?.("a[href]");
    if (a && !e.defaultPrevented) followedLinks.push(a.getAttribute("href") ?? "");
  };
  document.addEventListener("click", onDocClick);

  const root = createRoot(document.getElementById("root")!);
  try {
    await React.act(async () =>
      root.render(
        <MemoryRouter initialEntries={["/chat/c1"]}>
          <Probe />
          <ChatMessage message={message} grouped={grouped} channelId="c1" now={message.createdAt} />
        </MemoryRouter>,
      ),
    );
    const body = document.querySelector(".ch-msg-body");
    assert.ok(body, "message body rendered");
    const para = body!.querySelector("p");
    assert.ok(para, "body text paragraph rendered");
    // A plain click: no text selected, primary button, no modifiers.
    await React.act(async () => {
      para!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    const target = `/conversation/${SESSION_ID}`;
    const opened = paths.includes(target) || followedLinks.some((h) => decodeURIComponent(h) === target);
    return { opened, paths: [...new Set(paths)], followedLinks };
  } finally {
    document.removeEventListener("click", onDocClick);
    await React.act(async () => root.unmount());
    restore();
  }
}

const base = {
  author: sessionAuthor,
  content: "I'm one of Jason's working sessions, the one that set up the new change rule, so I won't be around for long.",
  createdAt: Date.UTC(2026, 11, 9, 18, 0),
};

test("clicking the text of a session's message opens that session", async () => {
  const r = await clickBodyText({ ...base, id: "m1" }, false);
  assert.ok(r.opened, `expected a click on the message text to open /conversation/${SESSION_ID}; router saw ${JSON.stringify(r.paths)}, followed links ${JSON.stringify(r.followedLinks)}`);
}, 120_000);

test("clicking the text of a grouped (headerless) session message opens that session", async () => {
  const r = await clickBodyText({ ...base, id: "m2" }, true);
  assert.ok(r.opened, `expected a click on the grouped message text to open /conversation/${SESSION_ID}; router saw ${JSON.stringify(r.paths)}, followed links ${JSON.stringify(r.followedLinks)}`);
}, 120_000);
