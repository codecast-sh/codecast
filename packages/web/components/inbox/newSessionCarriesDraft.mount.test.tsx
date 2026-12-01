// ct-104129: pressing New session while the open conversation's composer holds
// unsent text must carry that text into the new-session composer and clear it
// from the old conversation, so the thought lives in one place. An empty or
// whitespace-only source keeps New session's old behaviour.
// Run: cd packages/web && bun test --isolate components/inbox/newSessionCarriesDraft.mount.test.tsx
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true, url: "https://codecast.sh/inbox" });
const restoreGlobals = replaceGlobals({
  window: dom.window,
  document: dom.window.document,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import("react-dom/client");
const { ThemeContext } = await import("../ThemeProvider");
const { useInboxStore } = await import("../../store/inboxStore");
const { NewSessionButton } = await import("./NewSessionButton");
const { declareViewNav } = await import("../../store/viewNav");

const CONV = "k17abcdefghijklmnopqrstuvwxyz012"; // a 32-char Convex-shaped id
const TEXT = "actually this question about the deploy lock belongs in its own thread";

const host = document.createElement("div");
document.body.append(host);
let root: ReturnType<typeof createRoot> | null = null;

function openConversationWithDraft(text: string | null) {
  declareViewNav("gesture"); // the person opened this conversation
  useInboxStore.setState({
    composes: [],
    currentSessionId: CONV,
    currentConversation: { conversationId: CONV } as any,
  } as any);
  if (text == null) useInboxStore.getState().clearDraft(CONV);
  else useInboxStore.getState().setDraft(CONV, { draft_message: text });
  // The setup took: the conversation is open and its composer holds the text.
  expect(useInboxStore.getState().currentSessionId).toBe(CONV);
  expect(useInboxStore.getState().drafts[CONV]?.draft_message ?? null).toBe(text);
}

async function press(variant: "row" | "icon") {
  root = createRoot(host);
  await act(() => root!.render(
    <ThemeContext.Provider value={{ theme: "light", toggleTheme: () => {}, visualStyle: "modern", setVisualStyle: () => {} }}>
      <NewSessionButton variant={variant} />
    </ThemeContext.Provider>,
  ));
  const button = host.querySelector<HTMLButtonElement>(`button[data-new-session="${variant}"]`)!;
  await act(() => button.click());
}

const opened = () => useInboxStore.getState().composes.at(-1);
const oldDraft = () => useInboxStore.getState().drafts[CONV]?.draft_message ?? "";

beforeEach(() => useInboxStore.setState({ composes: [] } as any));
afterEach(async () => {
  if (root) await act(() => root!.unmount());
  root = null;
});
afterAll(() => { closeDomWindow(dom); restoreGlobals(); });

describe("New session with unsent text in the open conversation", () => {
  for (const variant of ["row", "icon"] as const) {
    test(`the ${variant} button carries the draft into the new composer and clears the old one`, async () => {
      openConversationWithDraft(TEXT);
      await press(variant);
      expect(opened()?.initialQuery).toBe(TEXT);
      expect(oldDraft().trim()).toBe("");
    });
  }

  test("an empty or whitespace-only source opens an empty composer as before", async () => {
    openConversationWithDraft("   ");
    await press("row");
    expect(opened()).toBeDefined();
    expect(opened()?.initialQuery ?? "").toBe("");
  });
});
