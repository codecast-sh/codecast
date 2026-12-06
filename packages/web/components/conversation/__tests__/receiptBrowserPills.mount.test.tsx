import { afterAll, describe, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import type { ReactElement } from "react";
import { replaceGlobals } from "../../../test-helpers/globals";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

// ct-106254: a folded run of tool calls that drove the cast browser carries
// "open tab" and "watch live" on its header. The whole header toggles the
// fold, so those pills must stay put when it opens: a click near a pill must
// never make the pill vanish from under the pointer.
// Run: bun test components/conversation/__tests__/receiptBrowserPills.mount.test.tsx

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
});
afterAll(() => {
  closeDomWindow(dom);
  restoreGlobals();
});

const { renderToStaticMarkup } = await import("react-dom/server");
const { MemoryRouter } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { ThemeContext } = await import("../../ThemeProvider");
const { offlineConvexClient } = await import("../../../test-helpers/offlineConvex");
const { AssistantBlock } = await import("../blocks/turnBlocks");

const client = offlineConvexClient();
type Style = "classic" | "modern";

function draw(el: ReactElement, style: Style): HTMLElement {
  const html = renderToStaticMarkup(
    <ConvexProvider client={client}>
      <MemoryRouter>
        <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} }}>
          {el}
        </ThemeContext.Provider>
      </MemoryRouter>
    </ConvexProvider>,
  );
  const host = dom.window.document.createElement("div");
  host.innerHTML = html;
  return host;
}

let n = 0;
function bash(command: string, content: string) {
  const id = `receipt-pill-${n++}`;
  return { tool: { id, name: "Bash", input: JSON.stringify({ command }) }, result: { tool_use_id: id, content } };
}

const calls = [
  bash("cast browser open https://example.com", "Opened https://example.com\n[tab 7]"),
  bash("cast browser snapshot -i", "- button \"Sign in\" #e1\n[tab 7]"),
];

function receiptHead(style: Style, expanded: boolean): Element {
  const host = draw(
    <AssistantBlock
      content="Opened the page."
      timestamp={1}
      messageId="m-receipt-pills"
      conversationId={"jx7receiptpills" as any}
      toolCalls={calls.map((c) => c.tool)}
      toolResults={calls.map((c) => c.result)}
      density="condensed"
      condensedReceipt={{ entries: [{ messageId: "m-receipt-pills", timestamp: 1, tools: calls.map((c) => c.tool) }], expanded, onToggle: () => {} }}
    />,
    style,
  );
  const head = host.querySelector("[data-cc-tool-receipt]");
  if (!head) throw new Error("no receipt header drawn");
  return head;
}

const words = (el: Element) => (el.textContent ?? "").replace(/\s+/g, " ");

for (const style of ["classic", "modern"] as const) {
  describe(`${style}: a receipt that drove the cast browser`, () => {
    test("closed, its header carries open tab and watch live", () => {
      const head = receiptHead(style, false);
      expect(words(head)).toContain("open tab");
      expect(words(head)).toContain("watch live");
    });

    test("opened, its header still carries open tab and watch live", () => {
      const head = receiptHead(style, true);
      expect(words(head)).toContain("open tab");
      expect(words(head)).toContain("watch live");
    });
  });
}
