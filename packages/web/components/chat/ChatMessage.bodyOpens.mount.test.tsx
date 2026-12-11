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

type ClickOpts = {
  /** What to click inside the body; the first paragraph by default. */
  pick?: (body: Element) => Element | null;
  /** Runs just before the click, in the test's window (e.g. select text). */
  before?: (win: Window, el: Element) => void;
  detail?: number;
  target?: string;
};

async function clickBodyText(message: ChatMessageView, grouped: boolean, opts: ClickOpts = {}) {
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
    const para = opts.pick ? opts.pick(body!) : body!.querySelector("p");
    assert.ok(para, "click target rendered");
    opts.before?.(dom.window as unknown as Window, para!);
    // A plain click: no text selected, primary button, no modifiers.
    await React.act(async () => {
      para!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, detail: opts.detail ?? 1 }));
    });
    const target = opts.target ?? `/conversation/${SESSION_ID}`;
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

test("a role's message opens the role's page", async () => {
  const r = await clickBodyText(
    { ...base, id: "m3", author: { id: "u2", name: "Eng lead", isAgent: true, role: { shortId: "eng", title: "Engineering lead" } } as ChatMessageView["author"] },
    false,
    { target: "/org/eng" },
  );
  assert.ok(r.opened, `role message should open /org/eng; router saw ${JSON.stringify(r.paths)}`);
}, 120_000);

test("a person's message opens nothing", async () => {
  const r = await clickBodyText({ ...base, id: "m4", author: { id: "u3", name: "Jason" } }, false);
  assert.deepEqual(r.paths, ["/chat/c1"], "a person's line stays put");
}, 120_000);

test("clicking with text selected, or a double click, opens nothing", async () => {
  const selected = await clickBodyText({ ...base, id: "m5" }, false, {
    before: (win, el) => {
      const range = win.document.createRange();
      range.selectNodeContents(el);
      win.getSelection()!.removeAllRanges();
      win.getSelection()!.addRange(range);
    },
  });
  assert.deepEqual(selected.paths, ["/chat/c1"], "a click that ends a selection does not navigate");
  const dbl = await clickBodyText({ ...base, id: "m6" }, false, { detail: 2 });
  assert.deepEqual(dbl.paths, ["/chat/c1"], "the second click of a double click does not navigate");
}, 120_000);

test("a link inside the text keeps its own click", async () => {
  const r = await clickBodyText(
    { ...base, id: "m7", content: "See [the docs](https://example.com/docs) for the rule." },
    false,
    { pick: (body) => body.querySelector("a") },
  );
  assert.ok(!r.paths.includes(`/conversation/${SESSION_ID}`), `the link's own click must win; router saw ${JSON.stringify(r.paths)}`);
}, 120_000);
