import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../../test-helpers/globals";

// ct-112153. Claude Code's own "This session belongs to another account"
// prompt reached the card as Continue / Cancel. Continue brought the prompt
// back each time, so the session could not go on, and the card offered no way
// to carry its work into a new session: the person cancelled, opened a new
// session, picked the folder and typed "continue the work from that session"
// by hand, while Fork and Hand off sat unseen in the session control menu.
// A card that answering alone cannot get past offers both, in the classic
// sheet and in the modern dock; an ordinary question from a working agent
// does not.
mock.module("next/link", () => ({ default: ({ children, href, ...rest }: any) => <a href={typeof href === "string" ? href : "#"} {...rest}>{children}</a> }));
mock.module("../../../lib/convexUrl", () => ({ CONVEX_URL: "https://convex.test", getConvexUrl: () => "https://convex.test" }));
mock.module("../../../hooks/useQueryNoThrow", () => ({ useQueryNoThrow: () => ({ data: undefined, error: null }) }));
mock.module("../../../hooks/useSyncPendingPermissions", () => ({ usePendingPermissions: () => undefined }));
mock.module("../../../hooks/useJumpToDecisionAsk", () => ({ useJumpToDecisionAsk: () => async () => true, locateDecisionAsk: async () => null }));
mock.module("../../PublishedPageEmbed", () => ({ PublishedPageEmbed: () => null }));

import { SessionDecisionCard } from "../../SessionDecisionCard";
import { ThemeContext } from "../../ThemeProvider";
import { useInboxStore } from "../../../store/inboxStore";
import { closeDomWindow } from "../../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} disconnect() {} unobserve() {} },
  IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");

afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

// The prompt as the daemon turns a terminal dialog into a poll.
function askMessages(question: string, options: { label: string; description?: string }[]) {
  return [{
    _id: "m1",
    role: "assistant",
    content: "",
    timestamp: Date.now() - 60_000,
    tool_calls: [{ id: "tu1", name: "AskUserQuestion", input: JSON.stringify({ questions: [{ header: "Session", question, options, multiSelect: false }] }) }],
  }];
}

const item: any = { key: "ask:c1", source: "ask", conversationId: "c1", question: "", options: [], blocking: true, createdAt: Date.now() - 60_000 };

async function mount(style: "classic" | "modern", messages: any[]) {
  useInboxStore.setState((s: any) => ({ messages: { ...s.messages, c1: messages } }));
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  const root = createRoot(pane);
  await act(() => root.render(
    <MemoryRouter>
      <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: style, setVisualStyle: () => {} } as any}>
        <SessionDecisionCard item={item} stepper={null} />
      </ThemeContext.Provider>
    </MemoryRouter>,
  ));
  return { pane, unmount: () => act(() => root.unmount()) };
}

const named = (pane: HTMLElement, re: RegExp) =>
  Array.from(pane.querySelectorAll<HTMLElement>("button, [role=button], a")).filter((b) =>
    re.test([b.textContent, b.getAttribute("aria-label"), b.getAttribute("title")].join(" ")));

const stuck = askMessages("This session belongs to another account", [
  { label: "Continue", description: "confirm" },
  { label: "Cancel", description: "exit" },
]);

for (const style of ["classic", "modern"] as const) {
  test(`${style}: the stuck "belongs to another account" card offers Fork and Hand off beside Continue and Cancel`, async () => {
    const { pane, unmount } = await mount(style, stuck);
    expect(pane.textContent).toContain("belongs to another account");
    expect(pane.textContent).toContain("Continue");
    expect(pane.textContent).toContain("Cancel");
    expect(named(pane, /\bfork\b/i).length).toBeGreaterThan(0);
    expect(named(pane, /hand\s*off/i).length).toBeGreaterThan(0);
    unmount();
  });
}

test("an ordinary question from a working agent offers no Fork or Hand off", async () => {
  const { pane, unmount } = await mount("classic", askMessages("Ship the renderer behind a flag?", [
    { label: "Ship now" },
    { label: "Flag it" },
  ]));
  expect(pane.textContent).toContain("Ship the renderer");
  expect(named(pane, /\bfork\b/i)).toHaveLength(0);
  expect(named(pane, /hand\s*off/i)).toHaveLength(0);
  unmount();
});
