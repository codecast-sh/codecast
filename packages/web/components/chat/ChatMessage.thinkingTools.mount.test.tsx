import assert from "node:assert/strict";
import { test } from "bun:test";
import { replaceGlobals } from "../../test-helpers/globals";
import type { ChatMessageView } from "./chatTypes";

// An agent's "thinking" placeholder row is tombstoned by the server when the
// agent's turn ends (closeRow in convex/chatSessionReplies.ts sets deleted_at).
// A reaction pressed on it can then fail as deleted, so the hover toolbar must
// not offer reactions on a row that is still thinking or streaming.
for (const agentStatus of ["thinking", "streaming"] as const) {
  test(`an agent row that is ${agentStatus} offers no reactions`, async () => {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM('<div id="root"></div>', { url: "https://local.codecast.sh/chat/c1" });
    const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
    const React = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { ChatMessage } = await import("./ChatMessage");
    const message: ChatMessageView = {
      id: "thinking1",
      author: { id: "s1", name: "Agent" },
      content: "",
      createdAt: Date.UTC(2026, 10, 7, 22, 6),
      agentStatus,
    };
    const root = createRoot(document.getElementById("root")!);
    try {
      await React.act(async () =>
        root.render(<ChatMessage message={message} channelId="c1" now={message.createdAt} onReact={() => {}} />),
      );
      const reactTools = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title^="React "], button[title="More reactions"]'));
      assert.deepEqual(reactTools.map((b) => b.title), [], "no reaction controls on a placeholder row");
    } finally {
      await React.act(async () => root.unmount());
      restore();
    }
  }, 120_000);
}
