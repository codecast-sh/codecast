// The sync chip's menu, whole, with every submenu laid open: what it says of
// files that stayed on their own machine, and which of them it offers to fetch.
import { expect, mock, test } from "bun:test";
import { realInboxStore, restoreInboxStoreAfterAll } from "./__tests__/mockInboxStore";
restoreInboxStoreAfterAll();

const KEY = { path: "packages/convex/.env.local", reason: "credential", side: "laptop" } as const;
const FILM = { path: "a.mp4", reason: "media", bytes: 5 * 1048576, side: "laptop" } as const;

test("the menu offers to fetch what stayed behind, never a credential file", async () => {
  const React = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const mirror = { device_id: "mac", status: "live", at: 1, skipped: [] as unknown[] };
  const state = { sessions: { c: { local_mirror: mirror } }, conversations: {}, resolveLiveSessionId: (id: string) => id, setLocalMirror() {} };
  mock.module("../store/inboxStore", () => ({ ...realInboxStore, useInboxStore: Object.assign((sel: (s: unknown) => unknown) => sel(state), { getState: () => state, getInitialState: () => state, subscribe: () => () => {} }) }));
  const realBadge = { ...(await import("./DeviceBadge")) };
  mock.module("./DeviceBadge", () => ({ ...realBadge, useDevices: () => ({ devices: [], byId: new Map() }) }));
  const realMenu = { ...(await import("./ui/dropdown-menu")) };
  const Open = ({ children }: { children?: React.ReactNode }) => React.createElement("div", null, children);
  mock.module("./ui/dropdown-menu", () => Object.fromEntries(Object.keys(realMenu).map((k) => [k, Open])));
  try {
    const { LocalMirrorChip } = await import("./LocalMirror");
    const text = (skipped: unknown[]) => {
      mirror.skipped = skipped;
      return renderToStaticMarkup(React.createElement(LocalMirrorChip, { conversationId: "c" })).replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
    };
    const named = "packages/convex/.env.local: a credential file that stays on its own machine";
    expect(text([FILM])).toContain("An agent fetches any of these with cast sync pull <path>. To sync one always");
    const both = text([FILM, KEY]);
    expect(both).toContain("An agent fetches any of these, except credential files, with cast sync pull <path>.");
    expect(both.indexOf(named)).toBeGreaterThan(-1);
    expect(both.indexOf(named)).toBeLessThan(both.indexOf("a.mp4"));
    const alone = text([KEY]);
    expect(alone).toContain(named);
    expect(alone).not.toContain("cast sync pull");
    expect(alone).not.toContain("[sync] always");
  } finally {
    mock.module("./DeviceBadge", () => realBadge);
    mock.module("./ui/dropdown-menu", () => realMenu);
  }
});
