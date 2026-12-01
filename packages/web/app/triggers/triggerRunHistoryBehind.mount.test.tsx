// ct-104222: a trigger's page listed a newest run far older than the trigger's
// own record of its last firing, and said nothing about the gap. The replay
// (rp-33432) showed a daily trigger with "Runs 16 · Last run 4h 14m ago" in
// its vitals, while its Run history read "13 recorded · #13 6d 4h ago" as if
// that were the whole story: the history was painted from cached rows while
// the live list had not answered. A person cannot tell from that page whether
// the recurring work is happening.
//
// The page must not present a history that is behind the trigger's last
// firing as current: either the newest firing is in the list, or the list says
// it is behind (still loading, refreshing, or missing runs). A history that is
// up to date carries no such notice.
import { afterAll, describe, expect, mock, test } from "bun:test";
import { installModernDom } from "../../test-helpers/modernDom";

installModernDom("https://app.test/triggers/tr-7253");

const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;

const trigger = {
  _id: "tr7253",
  short_id: "tr-7253",
  user_id: "users_me",
  is_own: true,
  title: "Daily Sentry triage: iOS + Android native apps",
  prompt: "Each day, find new or regressed native app crashes.",
  schedule_type: "recurring",
  interval_ms: D,
  status: "scheduled",
  run_at: NOW + 19 * H + 42 * 60_000,
  last_run_at: NOW - 4 * H - 14 * 60_000,
  run_count: 16,
  created_at: NOW - 30 * D,
  updated_at: NOW - 4 * H,
  agent_type: "claude_code",
  mode: "apply",
  project_path: "/Users/a/src/app",
};

// The cached history: 13 spawned runs, the newest 6d 4h old.
const cachedRuns = (newestAgo: number) =>
  Array.from({ length: 13 }, (_, i) => ({
    _id: `conv${13 - i}`,
    run_key: `conv${13 - i}`,
    kind: "spawn",
    title: "Sentry triage iOS Android",
    created_at: NOW - newestAgo - i * D,
    status: "completed",
    task_id: trigger._id,
  }));

let current: any = trigger;
const realTriggers = { ...(await import("../../hooks/useSyncTriggers")) };
mock.module("../../hooks/useSyncTriggers", () => ({
  ...realTriggers,
  useTriggers: () => ({ tasks: [current], ready: true }),
  useSyncTriggerHistory: () => {},
}));
const realAuth = { ...(await import("../../components/AuthGuard")) };
mock.module("../../components/AuthGuard", () => ({ ...realAuth, AuthGuard: ({ children }: any) => children }));
const realLayout = { ...(await import("../../components/DashboardLayout")) };
mock.module("../../components/DashboardLayout", () => ({ ...realLayout, DashboardLayout: ({ children }: any) => children }));

const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Routes, Route } = await import("react-router");
const { ConvexProvider } = await import("convex/react");
// The offline client never answers: the live webListRuns is held back, as it
// was in the 1.7 seconds before the person clicked the stale newest run.
const { offlineConvexClient } = await import("../../test-helpers/offlineConvex");
const { useInboxStore } = await import("../../store/inboxStore");
const { default: TriggerDetailPage } = await import("./[id]/page");

const convex = offlineConvexClient();

async function renderPage(runs: any[]) {
  useInboxStore.setState({
    currentUser: { _id: "users_me" },
    agentTaskRuns: Object.fromEntries(runs.map((r) => [r.run_key, r])),
  } as any);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <ConvexProvider client={convex}>
        <MemoryRouter initialEntries={["/triggers/tr-7253"]}>
          <Routes>
            <Route path="/triggers/:id" element={<TriggerDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConvexProvider>,
    ),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
  const text = host.textContent ?? "";
  // The run history panel: from its heading to the next section's.
  const start = text.indexOf("Run history");
  const end = text.indexOf("Briefing", start);
  const history = start >= 0 ? text.slice(start, end > start ? end : undefined) : "";
  return {
    text,
    history,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

// Words a history says when it knows it is behind. "older" is left out: the
// list's own "show 5 more · 5 older" pager says it.
const BEHIND = /loading|refreshing|updating|syncing|missing|not (yet )?(listed|shown|recorded|in)|behind|out of date|stale|incomplete|unrecorded/i;

// An alarm, as against a plain "refreshing": what a history within its
// schedule must never say.
const ALARM = /missing|missed|behind|out of date|stale|incomplete|unrecorded|overdue/i;

afterAll(() => {
  useInboxStore.setState({ agentTaskRuns: {} } as any);
});

describe("a trigger's run history behind its last firing", () => {
  test("a history whose newest run is 6 days older than the last firing says so", async () => {
    current = trigger;
    const page = await renderPage(cachedRuns(6 * D + 4 * H));
    // The page knows the trigger last fired 4h 14m ago…
    expect(page.text).toContain("4h 14m ago");
    expect(page.history).toContain("Run history");
    // …so its history either lists that firing as the newest run, or says it
    // is behind. Today it lists "#13 6d 4h ago" first, with neither.
    const listsLastFiring = /#\d+\s*4h 14m ago/.test(page.history);
    const saysBehind = BEHIND.test(page.history);
    expect({ listsLastFiring, saysBehind, history: page.history.slice(0, 160) }).toMatchObject(
      listsLastFiring ? { listsLastFiring: true } : { saysBehind: true },
    );
    await page.unmount();
  });

  test("an up-to-date history raises no alarm", async () => {
    current = trigger;
    const page = await renderPage(cachedRuns(4 * H + 14 * 60_000));
    expect(page.history).toMatch(/#13\s*4h 14m ago/);
    expect(page.history.match(ALARM)).toBeNull();
    await page.unmount();
  });
});
