import { afterAll, expect, test } from "bun:test";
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
const device: any = {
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

const { createRoot } = await import("react-dom/client");
const { useInboxStore } = await import("../../store/inboxStore");
const { LimitParkCard } = await import("../LimitParkCard");
const { settingsDataKey } = await import("../../lib/settingsData");
const client = {
  url: "https://park-card-fixture.invalid",
  connectionState: () => ({ isWebSocketConnected: true }),
  subscribeToConnectionState: () => () => {},
  mutation: async () => ({}),
  watchQuery: () => ({ onUpdate: () => () => {}, localQueryResult: () => undefined, journal: () => undefined }),
} as unknown as ConvexReactClient;

afterAll(() => { closeDomWindow(dom); restore(); });

async function card(agent_type: string, message: string, row: Record<string, unknown> = {}, parkedAt = now - 60_000) {
  const roster = settingsDataKey("accountProfiles", "me")!;
  useInboxStore.setState((s: any) => ({ currentUser: { _id: "me" }, settingsData: { [roster]: { _id: roster, value: { devices: [device] } } }, sessions: { ...s.sessions, [agent_type]: { _id: agent_type, agent_type, owner_device_id: "mac", ...row } } }));
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(() => root.render(
    <ConvexProvider client={client}><MemoryRouter>
      <LimitParkCard message={message} timestamp={parkedAt} conversationId={agent_type} live />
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

const PRINTED = "Usage limit · You've hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 30th, 2099 2:12 PM.";
const gpt = device.codex_accounts.profiles[0];

test("only a machine login offers another Codex account with room", async () => {
  device.codex_switchable = true;
  device.codex_accounts.profiles = [gpt, { name: "next", email: "next@chatgpt.test",
    usage: { fetched_at: now, weekly: { percent: 10, resets_at: now + HOUR } } }];
  try {
    const { text } = await card("codex", PRINTED);
    expect(text).toContain("Continue on next@chatgpt.test");
    expect(text).toContain("Auto-switch is on");
    expect(text).not.toContain("claude.test");
    expect((await card("codex", PRINTED, { codex_profile: "work" })).text).not.toContain("Continue on");
  } finally {
    delete device.codex_switchable;
    device.codex_accounts.profiles = [gpt];
  }
});

test("a session still on the login the machine left reads that login's meter", async () => {
  device.codex_accounts.profiles = [gpt, { name: "old", email: "old@chatgpt.test", usage: { fetched_at: now, session: { percent: 100, resets_at: now + 5.5 * HOUR } } }];
  const { text } = await card("codex", PRINTED, { codex_account: "old" });
  expect(text).toContain("Session limit on old@chatgpt.test · resets in 5h");
  // The loop resumes from the machine's login, so this reset promises nothing.
  expect(text).not.toContain("Resumes on its own");
  expect(text).toContain("Parked until this machine's current ChatGPT login has room, or you continue it.");
  // A login this machine no longer lists has no meter: the banner's own time stands.
  expect((await card("codex", PRINTED, { codex_account: "gone" })).text).not.toContain("Weekly limit");
  device.codex_accounts.profiles = [gpt];
});

test("a Codex profile session, which nothing continues, promises nothing and names no machine login", async () => {
  const { text } = await card("codex", PRINTED, { codex_profile: "work" });
  expect(text).toContain("Parked until you continue it.");
  expect(text).not.toContain("Resumes on its own");
  expect(text).not.toContain("me@chatgpt.test");
  expect(text).not.toContain("Weekly limit");
});

test("a metered window that rolled reads as open, never as the printed clock again", async () => {
  device.codex_accounts.profiles = [{ ...gpt, usage: { fetched_at: now, weekly: { percent: 100, resets_at: now - 30_000 } } }];
  const { text } = await card("codex", PRINTED);
  expect(text).toContain("window reset");
  expect(text).toContain("Continue");
  expect(text).not.toContain("resets in");
  device.codex_accounts.profiles = [gpt];
});

const RESUMES = "Resumes on its own when the window resets";
const STAYS = "Parked until you continue it.";
async function inMode(mode: Record<string, boolean>, run: () => Promise<void>) {
  const before = { auto_switch: device.auto_switch, auto_continue: device.auto_continue, ask_first: device.ask_first };
  Object.assign(device, mode);
  try { await run(); } finally { Object.assign(device, before); }
}

for (const ask_first of [false, true]) {
  test(`without auto-switch${ask_first ? ", asking first" : ""}, only a reset the loop still acts on is promised`, () =>
    inMode({ auto_switch: false, auto_continue: true, ask_first }, async () => {
      const weekly = (await card("codex", PRINTED)).text;
      expect(weekly).toContain("Weekly limit on me@chatgpt.test · resets in 2d");
      expect(weekly).toContain(STAYS);
      expect(weekly).not.toContain(RESUMES);
      // Still on a login the machine left, with the machine's own spent for days.
      const old = (await card("codex", PRINTED, { codex_account: "gone" })).text;
      expect(old).toContain(STAYS);
      expect(old).not.toContain("has room");
      device.codex_accounts.profiles = [{ ...gpt, usage: { fetched_at: now, session: { percent: 100, resets_at: now + 4 * HOUR } } }];
      expect((await card("codex", PRINTED)).text).toContain(RESUMES);
      expect((await card("codex", PRINTED, { codex_account: "gone" })).text).toContain("current ChatGPT login has room");
      device.codex_accounts.profiles = [gpt];
    }));
}

test("a Claude limit follows the same rule", () =>
  inMode({ auto_switch: false, auto_continue: true }, async () => {
    device.auto_switch_state = {};
    const at = (h: number) => `${new Date(now + h * HOUR).getUTCHours() % 12 || 12}${new Date(now + h * HOUR).getUTCHours() < 12 ? "am" : "pm"}`;
    expect((await card("claude_code", `Session limit · resets ${at(3)} (UTC)`)).text).toContain(RESUMES);
    expect((await card("claude_code", `Weekly limit · resets ${at(12)} (UTC)`)).text).toContain(STAYS);
    device.auto_switch_state = { last_action: "switch:two", last_action_at: now };
  }));

test("a continue recorded hours ago does not keep a stopped session recovering; a fresh one does", async () => {
  const before = device.auto_switch_state;
  device.codex_accounts.profiles = [{ ...gpt, usage: { fetched_at: now, weekly: { percent: 18, resets_at: now + 90 * HOUR } } }];
  device.auto_switch_state = { last_action: "manual", last_action_at: now - 2.7 * HOUR };
  const stale = (await card("codex", PRINTED, {}, now - 28 * HOUR)).text;
  expect(stale).toContain("window open again");
  expect(stale).toContain("continue it.Continue");
  expect(stale).not.toContain("Recovering");
  device.auto_switch_state = { last_action: "manual", last_action_at: now - 60_000 };
  expect((await card("codex", PRINTED, {}, now - 28 * HOUR)).text).toContain("Recovering");
  device.auto_switch_state = before;
  device.codex_accounts.profiles = [gpt];
});

test("a card opened after the meter was read again with room says the window is open", async () => {
  device.codex_accounts.profiles = [{ ...gpt, usage: { fetched_at: now - 60_000, weekly: { percent: 0, resets_at: now + 160 * HOUR } } }];
  const { text } = await card("codex", PRINTED, {}, now - 3 * HOUR);
  expect(text).toContain("window open again");
  expect(text).toContain("continue it.Continue");
  expect(text).not.toContain("resets in");
  // A reading taken right after the park can lag it, so it proves nothing.
  expect((await card("codex", PRINTED, {}, now - 90_000)).text).not.toContain("window open again");
  device.codex_accounts.profiles = [gpt];
});

test("a Claude park on the same machine still follows the Claude switch", async () => {
  const { text } = await card("claude_code", "Weekly limit · resets 7am (UTC)");
  expect(text).toContain("Recovering");
  expect(text).toContain("two@claude.test");
});
