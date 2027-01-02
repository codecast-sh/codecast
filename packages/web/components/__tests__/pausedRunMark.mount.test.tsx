// A paused trigger whose run is still going wears the mark a running trigger has, beside the paused one it has today, on every
// screen that draws either: its roster row, the pill and the single trigger's status word on a session's panel, and the dot the
// trigger's page, the object card and the pill that names it share. Scheduled, running and plain paused rows are drawn as they
// were, and a lapsed lease is no run.
import "fake-indexeddb/auto";
import { afterAll, expect, setSystemTime, test } from "bun:test";
import { closeDomWindow } from "../../test-helpers/domGlobals";

const { JSDOM } = await import("jsdom");
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://local.codecast.sh/triggers", pretendToBeVisual: true });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "localStorage", "MutationObserver", "CustomEvent"]) {
  const v = (dom.window as any)[key];
  if (v !== undefined) Object.defineProperty(globalThis, key, { value: v, configurable: true, writable: true });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterAll(() => { setSystemTime(); closeDomWindow(dom); });

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { TriggerRowItem } = await import("../TriggerRow");
const { TriggerPill, SingleHeader, SetRowMark } = await import("../TriggerContextPanel");
const { CardBarStrip } = await import("../GlobalSessionPanel");
const { PausedRunDot } = await import("../PausedRunDot");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");

const convex = offlineConvexClient();
const MIN = 60_000;
const T = Date.UTC(2027, 0, 1, 12, 0, 0);
const base = { user_id: "u", prompt: "p", schedule_type: "recurring", interval_ms: 3_600_000, created_at: T - 1e6, updated_at: T - 1e6, run_count: 1 };
const lease = { lease_holder: "dev-a", lease_expires_at: T + 10 * MIN };
const ROWS: Record<string, any> = {
  scheduled: { ...base, _id: "scheduled", title: "Morning digest", status: "scheduled", run_at: T + 3_600_000 },
  running: { ...base, _id: "running", title: "Nightly sweep", status: "running", ...lease },
  paused: { ...base, _id: "paused", title: "Weekly recap", status: "paused" },
  live: { ...base, _id: "live", title: "Inbox triage", status: "paused", ...lease },
};

async function draw(el: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ConvexProvider, { client: convex }, React.createElement(MemoryRouter, null, el))));
  const out = { ping: host.querySelectorAll(".animate-ping").length, pulse: host.querySelectorAll(".animate-pulse").length, dot: host.querySelectorAll(".bg-sol-green").length, text: host.textContent ?? "", dim: !!host.querySelector(".opacity-55, .opacity-70, .opacity-80") };
  await act(async () => root.unmount());
  host.remove();
  return out;
}
const put = (rows: any[]) => useInboxStore.setState({ agentTasks: Object.fromEntries(rows.map((r) => [r._id, r])) } as any);
const rowItem = (t: any) => React.createElement(TriggerRowItem, { row: { task: t, openId: undefined } as any, onOpen: () => {} });
const pill = (t: any) => React.createElement(TriggerPill, { task: t, now: Date.now(), active: false, onClick: () => {} });
const single = (t: any) => React.createElement(SingleHeader, { task: t, isLoop: false, expanded: false, now: Date.now(), conversationId: "c", onToggle: () => {} });

test("the roster row: the live pulse beside the paused look, for the paused row with a run going and the running one, and for no other", async () => {
  setSystemTime(new Date(T));
  put(Object.values(ROWS));
  const seen: Record<string, any> = {};
  for (const [k, t] of Object.entries(ROWS)) seen[k] = await draw(rowItem(t));
  expect(Object.fromEntries(Object.entries(seen).map(([k, v]) => [k, v.ping > 0]))).toEqual({ scheduled: false, running: true, paused: false, live: true });
  expect(seen.live.dim).toBe(true); // the paused look stays
  expect(seen.live.text).toContain("paused"); // and its word, with no new sentence
  expect(seen.live.text).toBe(seen.paused.text.replace("Weekly recap", "Inbox triage"));
  expect(seen.running.dim).toBe(false);
});

test("a lapsed lease is no run: the row is the paused one", async () => {
  setSystemTime(new Date(T + 11 * MIN)); // past the lease (T + 10 min), and no beat came
  put(Object.values(ROWS));
  expect((await draw(rowItem(ROWS.live))).ping).toBe(0);
  expect((await draw(rowItem(ROWS.running))).ping).toBeGreaterThan(0); // a running row is running whatever its lease
});

test("the session's trigger panel: the pill and the single trigger's status word", async () => {
  setSystemTime(new Date(T));
  put(Object.values(ROWS));
  const pills: Record<string, boolean> = {};
  const words: Record<string, { pulse: number; text: string }> = {};
  for (const [k, t] of Object.entries(ROWS)) {
    pills[k] = (await draw(pill(t))).ping > 0;
    const s = await draw(single(t));
    words[k] = { pulse: s.pulse, text: s.text };
  }
  expect(pills).toEqual({ scheduled: false, running: true, paused: false, live: true });
  expect({ scheduled: words.scheduled!.pulse, running: words.running!.pulse, paused: words.paused!.pulse, live: words.live!.pulse }).toEqual({ scheduled: 0, running: 1, paused: 0, live: 1 });
  expect(words.live!.text).toContain("paused");
  setSystemTime(new Date(T + 11 * MIN));
  expect((await draw(single(ROWS.live))).pulse).toBe(0);
});

test("the dot on the trigger's page and its pill: drawn for the paused row with a run going and for nothing else", async () => {
  setSystemTime(new Date(T));
  put(Object.values(ROWS));
  const dots: Record<string, number> = {};
  for (const [k, t] of Object.entries(ROWS)) dots[k] = (await draw(React.createElement(PausedRunDot, { task: t }))).dot;
  expect(dots).toEqual({ scheduled: 0, running: 0, paused: 0, live: 1 });
});

// One rule for a failed last run: a run going comes before it, on a paused row as on a running one, and the red mark is back once the run ends.
const FAILED = { last_run_failed: true, last_run_summary: "Failed: the invented step timed out" };
const failing = { live: { ...ROWS.live, ...FAILED }, ended: { ...ROWS.paused, ...FAILED }, running: { ...ROWS.running, ...FAILED } };
const marks = async (el: React.ReactElement) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ConvexProvider, { client: convex }, React.createElement(MemoryRouter, null, el))));
  const out = { green: host.querySelectorAll(".bg-sol-green, .bg-sol-green\\/40").length > 0, red: host.querySelectorAll(".bg-sol-red, .border-l-sol-red").length > 0 };
  await act(async () => root.unmount());
  host.remove();
  return out;
};

test("a failed last run: the run going wins on a paused row as on a running one, on every screen, and the red is back when the run ends", async () => {
  setSystemTime(new Date(T));
  put(Object.values(failing));
  const screens: Record<string, (t: any) => React.ReactElement> = {
    row: rowItem,
    pill,
    single,
    setRow: (t) => React.createElement(SetRowMark, { task: t }),
    strip: (t) => React.createElement(CardBarStrip, { session: { _id: "s1" } as any, rows: [{ task: t, openId: undefined } as any], isActive: false, onOpen: () => {}, onOpenSession: () => {} }),
  };
  for (const [name, el] of Object.entries(screens)) {
    const live = await marks(el(failing.live));
    const running = await marks(el(failing.running));
    const ended = await marks(el(failing.ended));
    // One mark for the paused row with a run going: green, never red beside it (the running row is the rule it follows).
    expect({ name, green: live.green, red: live.red }).toEqual({ name, green: true, red: false });
    expect({ name, red: running.red }).toEqual({ name, red: false });
    expect({ name, green: ended.green, red: ended.red }).toEqual({ name, green: false, red: true });
  }
});
