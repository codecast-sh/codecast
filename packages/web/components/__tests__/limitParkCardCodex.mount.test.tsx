import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A Codex session's park: the card speaks about the ChatGPT login it ran on,
// and never offers a Claude account, which cannot continue it.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, MutationObserver: dom.window.MutationObserver, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });

const now = Date.now();
const HOUR = 3_600_000;
const device = {
  device_id: "mac", label: "Mac", is_remote: false, online: true, auto_switch: true, auto_continue: true, ask_first: false,
  active_email: "one@claude.test",
  profiles: [
    { name: "one", email: "one@claude.test", usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + 9 * HOUR } } },
    { name: "two", email: "two@claude.test", usage: { fetched_at: now, session: { percent: 1, resets_at: now + HOUR }, weekly: { percent: 1, resets_at: now + 9 * HOUR } } },
  ],
  codex_accounts: { active_email: "me@chatgpt.test", profiles: [{ name: "gpt", email: "me@chatgpt.test", usage: { fetched_at: now, weekly: { percent: 100, resets_at: now + 50 * HOUR } } }] },
  // The machine moved its Claude sessions a moment after this park.
  auto_switch_state: { last_action: "switch:two", last_action_at: now },
};
const realNoThrow = { ...(await import("../../hooks/useQueryNoThrow")) };
mock.module("../../hooks/useQueryNoThrow", () => ({ ...realNoThrow, useQueryNoThrow: () => ({ data: { devices: [device] } }) }));

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { LimitParkCard } = await import("../LimitParkCard");
const client = {
  url: "https://park-card-fixture.invalid",
  connectionState: () => ({ isWebSocketConnected: true }),
  subscribeToConnectionState: () => () => {},
  mutation: async () => ({}),
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
} as unknown as ConvexReactClient;

afterAll(() => { closeDomWindow(dom); restore(); });

async function card(agent_type: string, message: string) {
  useInboxStore.setState((s: any) => ({ sessions: { ...s.sessions, [agent_type]: { _id: agent_type, agent_type, owner_device_id: "mac" } } }));
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(() => root.render(
    <ConvexProvider client={client}><MemoryRouter>
      <LimitParkCard message={message} timestamp={now - 60_000} conversationId={agent_type} live />
    </MemoryRouter></ConvexProvider>,
  ));
  const out = { text: host.textContent ?? "", links: [...host.querySelectorAll("a")].map((a) => a.getAttribute("href")) };
  await act(() => root.unmount());
  return out;
}

test("a Codex park names its own login, window and reset, and no Claude account", async () => {
  const { text, links } = await card("codex", "Usage limit · You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 30th, 2026 2:12 PM.");
  expect(text).toContain("Weekly limit on me@chatgpt.test · resets in 2d");
  expect(text).toContain("Resumes on its own when the window resets");
  expect(text).not.toContain("claude.test");
  expect(text).not.toContain("Recovering");
  expect(links).toContain("https://chatgpt.com/settings/usage");
});

test("a Claude park on the same machine still follows the Claude switch", async () => {
  const { text } = await card("claude_code", "Weekly limit · resets 7am (UTC)");
  expect(text).toContain("Recovering");
  expect(text).toContain("two@claude.test");
});
