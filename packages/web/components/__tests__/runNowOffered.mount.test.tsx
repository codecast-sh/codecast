// Run now starts a second run when a trigger is already running, so every place that offers it asks runNowOffered: the roster row's
// hover button and context menu, the session panel's detail, the trigger's own page, the command palette and the delivery-failed
// block's "Run again". A paused trigger keeps it, with or without a run going: there it puts the trigger back to running.
import "fake-indexeddb/auto";
import { expect, mock, test } from "bun:test";
import { installModernDom, styleValue } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers");

const MIN = 60_000;
const lease = { lease_holder: "dev-a", lease_expires_at: Date.now() + 10 * MIN };
const base = { user_id: "u", prompt: "p", schedule_type: "recurring", interval_ms: 3_600_000, created_at: Date.now() - 1e6, updated_at: Date.now() - 1e6, run_count: 1, is_own: true };
const ROWS: Record<string, any> = {
  running: { ...base, _id: "running", short_id: "tr-1", title: "Nightly sweep", status: "running", ...lease },
  paused: { ...base, _id: "paused", short_id: "tr-2", title: "Weekly recap", status: "paused" },
  live: { ...base, _id: "live", short_id: "tr-3", title: "Inbox triage", status: "paused", ...lease },
};
const OFFERED = { running: false, paused: true, live: true };

const realTriggers = { ...(await import("../../hooks/useSyncTriggers")) };
mock.module("../../hooks/useSyncTriggers", () => ({ ...realTriggers, useTriggers: () => ({ tasks: Object.values(ROWS), ready: true }) }));

const convexReal = { ...(await import("convex/react")) };
mock.module("convex/react", () => ({ ...convexReal, useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }) }));

const realAuth = { ...(await import("../AuthGuard")) };
mock.module("../AuthGuard", () => ({ ...realAuth, AuthGuard: ({ children }: any) => children }));
const realLayout = { ...(await import("../DashboardLayout")) };
mock.module("../DashboardLayout", () => ({ ...realLayout, DashboardLayout: ({ children }: any) => children }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { TriggerRowItem } = await import("../TriggerRow");
const { TriggerDetail } = await import("../TriggerContextPanel");
const { DeliveryFailedBlock } = await import("../conversation/blocks/deliveryFailedBlock");
const { paletteActions } = await import("../../lib/paletteActions");
const { formatScheduledTask } = await import("@codecast/shared/contracts");
const { default: TriggerPage } = await import("../../app/triggers/[id]/page");
const { ThemeContext } = await import("../ThemeProvider");
const convex = offlineConvexClient();

async function draw(el: React.ReactElement, path = "/") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(React.createElement(ConvexProvider, { client: convex }, React.createElement(ThemeContext.Provider, { value: styleValue("classic") }, React.createElement(MemoryRouter, { initialEntries: [path] }, el)))));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  const text = host.textContent ?? "";
  const labels = [...host.querySelectorAll("button")].map((b) => (b.getAttribute("aria-label") ?? b.textContent ?? "").trim());
  await act(async () => root.unmount());
  host.remove();
  return { text, labels };
}
const each = async (fn: (row: any) => Promise<boolean>) => {
  const out: Record<string, boolean> = {};
  for (const [k, row] of Object.entries(ROWS)) out[k] = await fn(row);
  return out;
};
useInboxStore.setState({ agentTasks: Object.fromEntries(Object.values(ROWS).map((r) => [r._id, r])) } as any);

test("the roster row's hover button", async () => {
  expect(await each(async (t) => (await draw(React.createElement(TriggerRowItem, { row: { task: t, openId: undefined } as any, onOpen: () => {} }))).labels.includes("Run now"))).toEqual(OFFERED);
});

test("the session panel's detail", async () => {
  const detail = (t: any) => React.createElement(TriggerDetail, { task: t, isLoop: false, now: Date.now(), runs: [], conversationId: "c", setSize: 1, onShowAll: () => {} });
  expect(await each(async (t) => (await draw(detail(t))).text.includes("Run now"))).toEqual(OFFERED);
});

test("the trigger's own page", async () => {
  const page = React.createElement(Routes, null, React.createElement(Route, { path: "/triggers/:id", element: React.createElement(TriggerPage) }));
  expect(await each(async (t) => (await draw(page, `/triggers/${t._id}`)).text.includes("Run now"))).toEqual(OFFERED);
});

test("the command palette's row, and its key", async () => {
  const has = (t: any) => paletteActions("trigger" as any, [t]).some((a: any) => a.key === "trigger_runNow");
  expect(Object.fromEntries(Object.entries(ROWS).map(([k, t]) => [k, has(t)]))).toEqual(OFFERED);
});

test("the delivery-failed block's Run again", async () => {
  for (const [k, row] of Object.entries(ROWS)) {
    const message = formatScheduledTask({ title: "Inbox triage", task_id: row._id, trigger: row.short_id, event: "schedule", body: "Go." } as any);
    const { labels, text } = await draw(React.createElement(DeliveryFailedBlock, { notice: { writes: 3, submitted: false, message, complete: true }, conversationId: "c" }));
    expect(text.includes("Run again") || labels.includes("Run again")).toBe(OFFERED[k as keyof typeof OFFERED]);
  }
});

test("the delivery-failed block's Run again on a teammate's trigger, which the store keeps apart from your own", async () => {
  const own = useInboxStore.getState().agentTasks;
  const row = { ...ROWS.running, _id: "theirs", short_id: "tr-9", is_own: false };
  const message = formatScheduledTask({ title: "Inbox triage", task_id: row._id, trigger: row.short_id, event: "schedule", body: "Go." } as any);
  const offered = async (status: string) => {
    useInboxStore.setState({ agentTasks: {}, foreignTriggers: { theirs: { ...row, status } } } as any);
    const { labels, text } = await draw(React.createElement(DeliveryFailedBlock, { notice: { writes: 3, submitted: false, message, complete: true }, conversationId: "c" }));
    return text.includes("Run again") || labels.includes("Run again");
  };
  try {
    expect(await offered("running")).toBe(false);
    expect(await offered("scheduled")).toBe(true);
  } finally {
    useInboxStore.setState({ agentTasks: own, foreignTriggers: {} } as any);
  }
});
