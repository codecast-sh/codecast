import { afterAll, expect, mock, test } from "bun:test";
import { act } from "react";
import { JSDOM } from "jsdom";
import { ConvexProvider, type ConvexReactClient } from "convex/react";
import { getFunctionName } from "convex/server";
import { MemoryRouter } from "react-router";
import { replaceGlobals } from "../../test-helpers/globals";
import { closeDomWindow } from "../../test-helpers/domGlobals";

// A session parked on a limit while the person's recovery mode is off: the
// card says so and lets them turn recovery on right there, as the person's
// choice (no machine named in the write).

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost", pretendToBeVisual: true });
const restore = replaceGlobals({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, MutationObserver: dom.window.MutationObserver, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter, CustomEvent: dom.window.CustomEvent, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), localStorage: dom.window.localStorage, sessionStorage: dom.window.sessionStorage, IS_REACT_ACT_ENVIRONMENT: true });

const now = Date.now();
const baseDevice = { device_id: "mac", label: "Mac", is_remote: false, online: true, auto_switch: false, auto_continue: false, ask_first: false, profiles: [] as any[] };
let device: any = baseDevice;
const realRecovery = { ...(await import("../../hooks/useLimitRecovery")) };
mock.module("../../hooks/useLimitRecovery", () => ({
  ...realRecovery,
  useLimitRecovery: () => ({ now, device, phase: { phase: "parked" } }),
}));

const { createRoot } = await import("react-dom/client");
const { formatResetPhrase, parseLimitResetAt } = await import("../../lib/limitReset");
const { LimitParkCard } = await import("../LimitParkCard");

const mutations: Array<{ name: string; args: any }> = [];
const client = {
  url: "https://park-card-fixture.invalid",
  connectionState: () => ({ isWebSocketConnected: true }),
  subscribeToConnectionState: () => () => {},
  mutation: async (ref: any, args: any) => { mutations.push({ name: getFunctionName(ref), args }); return {}; },
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
} as unknown as ConvexReactClient;

afterAll(() => { closeDomWindow(dom); restore(); });

test("a parked card with recovery off offers the mode picker and writes the person's mode", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(
    <ConvexProvider client={client}><MemoryRouter>
      <LimitParkCard message="You've hit your weekly limit · resets 7am (UTC)" timestamp={now - 60_000} conversationId="c1" live />
    </MemoryRouter></ConvexProvider>,
  ));
  expect(host.textContent).toContain("Parked until you continue it.");
  expect(host.textContent).not.toContain("on this machine");

  const picker = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Auto-resume off"));
  expect(picker).toBeDefined();
  await act(async () => {
    picker!.dispatchEvent(new dom.window.PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    picker!.click();
  });
  const option = [...document.querySelectorAll<HTMLButtonElement>("[role=radio]")].find((b) => b.textContent?.includes("Continue on this account"));
  expect(option).toBeDefined();
  await act(async () => { option!.click(); });
  expect(mutations.at(-1)).toEqual({ name: "accountSwitch:setRecoveryMode", args: { mode: "resume" } });
  await act(() => root.unmount());
});

// ct-111478: a park no other account or model can take. Every saved account
// is spent, so the card must either say the session resumes by itself (and
// when) or offer the one press that makes it so; the mode picker and the
// Accounts link alone leave the person with nothing that moves the work.
const PARK = "You've hit your weekly limit · resets 7am (UTC)";
const spentWeek = { fetched_at: now - 60_000, weekly: { percent: 100, resets_at: now + 3 * 3_600_000 } };
const allSpent = [
  { name: "work", email: "work@x.com", usage: spentWeek },
  { name: "home", email: "home@x.com", usage: spentWeek },
];

async function mountPark() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(() => root.render(
    <ConvexProvider client={client}><MemoryRouter>
      <LimitParkCard message={PARK} timestamp={now - 60_000} conversationId="c1" live />
    </MemoryRouter></ConvexProvider>,
  ));
  return { host, unmount: () => act(() => root.unmount()) };
}

test("every account spent, ask-first mode: the card says it resumes by itself at the reset, not that a proposal is coming", async () => {
  device = { ...baseDevice, ask_first: true, active_email: "work@x.com", profiles: allSpent };
  const { host, unmount } = await mountPark();
  const text = host.textContent ?? "";
  expect(text).not.toContain("nothing has been proposed yet");
  expect(text).toMatch(/resumes?\b[^.]*\b(by itself|on its own)/i);
  // The reset time is stated in the "what next" line too, not only in the header.
  // ("in 6h 31m, at 7:00 AM": either half will do.)
  const phrase = formatResetPhrase(parseLimitResetAt(PARK, now - 60_000)!, now);
  const afterHeader = text.slice(text.indexOf(phrase) + phrase.length);
  expect(phrase.split(", ").some((part) => afterHeader.includes(part.replace(/^at /, "")))).toBe(true);
  await unmount();
  device = baseDevice;
});

test("every account spent, recovery off: one press on \"Resume at reset\" sets the person's mode to resume", async () => {
  device = { ...baseDevice, active_email: "work@x.com", profiles: allSpent };
  const { host, unmount } = await mountPark();
  const resume = [...host.querySelectorAll("button")].find((b) => /resume at reset/i.test(b.textContent ?? ""));
  expect(resume).toBeDefined();
  mutations.length = 0;
  await act(async () => { resume!.click(); });
  expect(mutations.at(-1)).toEqual({ name: "accountSwitch:setRecoveryMode", args: { mode: "resume" } });
  await unmount();
  device = baseDevice;
});

test("an account with room on an offline machine: the card names it and says the machine is offline", async () => {
  device = {
    ...baseDevice,
    online: false,
    ask_first: true,
    active_email: "work@x.com",
    profiles: [allSpent[0], { name: "spare", email: "spare@x.com", usage: { fetched_at: now - 60_000, weekly: { percent: 20, resets_at: now + 86_400_000 } } }],
  };
  const { host, unmount } = await mountPark();
  const text = host.textContent ?? "";
  expect(text).toContain("spare");
  expect(text).toMatch(/offline/i);
  expect(text).not.toContain("nothing has been proposed yet");
  await unmount();
  device = baseDevice;
});
