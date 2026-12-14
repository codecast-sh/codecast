// ct-110627: right after a person's first machine connects, the daemon has
// checked in but none of their sessions has reached the store yet. The home
// must keep saying "this machine is connected, sessions on the way", not drop
// to the empty board ("No sessions yet. Start one from the CLI") or ask them
// to install the CLI they just installed.
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { inboxCrawlWsKey } from "../../hooks/useSyncInboxSessions";
import { syncMetaKey } from "../../hooks/reconcileCrawl";
import { firstRun } from "../firstRun";

const REAL_ID = "k".repeat(32);
const floor = { [syncMetaKey("sessions", inboxCrawlWsKey("u_me"))]: { backfilledAt: 1 } };
const justConnected = { _id: "u_me", cli_version: "1.2.0", daemon_last_seen: Date.now(), last_heartbeat: Date.now() };
const syncing = { currentUser: justConnected, sessions: {}, pendingSessionCreates: {}, syncMeta: floor };

test("a machine that just connected, with no session synced yet, is still the first run", () => {
  // "no" swaps the home for the empty board; "unknown" shows the same empty board.
  expect(firstRun(syncing)).not.toBe("no");
  expect(firstRun(syncing)).not.toBe("unknown");
});

test("the first synced session, or one being created, ends it", () => {
  expect(firstRun({ ...syncing, sessions: { [REAL_ID]: {} } })).toBe("no");
  expect(firstRun({ ...syncing, sessions: { "stub-1": {} }, pendingSessionCreates: { "stub-1": Promise.resolve(REAL_ID) } })).toBe("no");
});

// The card itself, in a tab with no record of the connect (another tab or
// device ran `cast auth`, or sessionStorage was cleared): the account's own
// machine heartbeat says it is connected.
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "https://codecast.test/inbox", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "MutationObserver", "Event", "sessionStorage", "localStorage"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const convex = await import("convex/react");
mock.module("convex/react", () => ({
  ...convex,
  useMutation: () => async () => ({ token: "setup_tok_123456", expiresAt: Date.now() + 3_600_000 }),
  useAction: () => async () => null,
  useQueries: (queries: Record<string, unknown>) => Object.fromEntries(Object.keys(queries).map((k) => [k, true])),
}));
const { EmptyState } = await import("../../components/EmptyState");
const { useInboxStore } = await import("../../store/inboxStore");
const { CLI_CONNECTED_KEY } = await import("../../lib/cliConnected");
const { closeDomWindow } = await import("../../test-helpers/domGlobals");

beforeEach(() => { sessionStorage.removeItem(CLI_CONNECTED_KEY); });
afterAll(() => closeDomWindow(dom.window as any));

test("the first-run card says the machine is connected without the tab's connect stamp", async () => {
  useInboxStore.setState({ currentUser: justConnected as any, sessions: {}, syncMeta: floor as any });
  const root = createRoot(document.getElementById("root")!);
  await act(async () => root.render(<EmptyState variant="onboarding" title="" description="" />));
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  const text = document.body.textContent ?? "";
  await act(async () => root.unmount());
  expect(text).toContain("This machine is connected");
  expect(text).not.toContain("Generate install command");
});
