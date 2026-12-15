import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A session parked on a limit while auto-switch is on, but every saved account
// is spent and the machine has not (yet) stamped the exhaustion: the meters
// show it before the next check writes the stamp. No account has room, so the
// card must not promise a move to one and tell them there is nothing to do
// (ct-111991). It says what the stamp will say once it lands.

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, MutationObserver: dom.window.MutationObserver, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });

const now = Date.now();
const spent = { fetched_at: now - 60_000, session: { percent: 20, resets_at: now + 3 * 3600_000 }, weekly: { percent: 100, resets_at: now + 2 * 86_400_000 } };
const device = {
  device_id: "mac",
  label: "Mac",
  is_remote: false,
  online: true,
  auto_switch: true,
  auto_continue: false,
  ask_first: false,
  active_email: "a@example.com",
  // No exhausted_at yet.
  auto_switch_state: undefined,
  profiles: [
    { name: "a", email: "a@example.com", usage: spent },
    { name: "b", email: "b@example.com", usage: spent },
  ],
};
const realRecovery = { ...(await import("../../hooks/useLimitRecovery")) };
mock.module("../../hooks/useLimitRecovery", () => ({
  ...realRecovery,
  useLimitRecovery: () => ({ now, device, phase: { phase: "parked" } }),
}));

const { createRoot } = await import("react-dom/client");
const { LimitParkCard } = await import("../LimitParkCard");

const client = {
  url: "https://park-card-fixture.invalid",
  connectionState: () => ({ isWebSocketConnected: true }),
  subscribeToConnectionState: () => () => {},
  mutation: async () => ({}),
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
} as unknown as ConvexReactClient;

afterAll(() => { closeDomWindow(dom); restore(); });

test("auto-switch with every account spent does not promise a move to an account with room", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(
    <ConvexProvider client={client}><MemoryRouter>
      <LimitParkCard message="You've hit your weekly limit · resets 7am (UTC)" timestamp={now - 60_000} conversationId="c1" live />
    </MemoryRouter></ConvexProvider>,
  ));
  const text = host.textContent ?? "";
  expect(text).toContain("Weekly limit");
  expect(text).not.toContain("moving this session to an account with room");
  expect(text).not.toContain("nothing to do");
  expect(text).toContain("All accounts are at their limits — auto-switch will retry at the next window reset.");
  await act(() => root.unmount());
});
