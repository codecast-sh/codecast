// A run's page as one attempt at its change (docs/architecture/changes.md CH12): it names the change and which attempt it
// is, leads up to the change's page, and leaves out what that page says. A run with no change record keeps its page.
// Run: cd packages/web && bun test --isolate components/ship/__tests__/runAttempt.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { describeFailures, fixtureId, installDom, installMissingBackend, mountPage, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";

const RUN = fixtureId("runtwo");
const FIRST = fixtureId("runone");
const TASK = fixtureId("tskone");
installDom(`https://app.test/workflows/runs/${RUN}`);
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
const { useInboxStore } = await import("../../../store/inboxStore");
const { default: RunPage } = await import("../../../app/workflows/runs/[id]/page");

const WS = `team:${TEAM_ID}`;
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const row = (id: string, over: Record<string, unknown> = {}) => ({
  ...checkingRun(id), user_id: VIEWER_ID, workspace: WS, team_id: TEAM_ID, workflow_name: "change", task_id: TASK, task_short_id: "ct-7", task_title: "Stops say why",
  pr: { repository: "acme/app", number: 12, first_head_sha: "a".repeat(40), head_sha: "a".repeat(40) }, ...over,
});
const stopped = { status: "failed", fail_reason: "Stopped: CI failed", created_at: CHANGE_NOW - 9e6 };
const named = { change_id: changeRow(1)._id, change_short_id: "chg-1", change_title: "Say why it stopped" };

let mounted: Awaited<ReturnType<typeof mountPage>> | null = null;
beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  set({ pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, tasks: {} });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });
const show = async () => {
  mounted = await mountPage(`/workflows/runs/${RUN}`, { "/workflows/runs/:id": <RunPage /> });
  await mounted.waitFor(() => !!q("[data-run-report-head]"), 5_000);
  if (mounted.caught.length || mounted.uncaught.length) throw new Error(describeFailures(mounted));
};
const q = (sel: string) => document.querySelector<HTMLElement>(sel);
const has = (sel: string) => !!q(sel);

test("an attempt names its change, says which attempt it is, and leaves the rest to the change's page", async () => {
  set({ workflowRuns: { [RUN]: row(RUN, named), [FIRST]: row(FIRST, { ...named, ...stopped }) } });
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped", runs: [checkingRun(RUN), checkingRun(FIRST, stopped)] });
  await show();
  expect(document.body.textContent).toContain("Attempt 2 of 2");
  expect(document.body.textContent).toContain("Say why it stopped");
  expect(q("[data-run-change] a")!.getAttribute("href")).toBe("/changes/chg-1");
  expect(has('a[title="Back to chg-1"][href="/changes/chg-1"], [data-cc-crumb="/changes/chg-1"]')).toBe(true);
  // Its change is named once, by the link under the attempt's own name, beside the task it is for.
  expect(q("[data-run-subtitle]")!.textContent).toContain("Say why it stopped chg-1");
  expect(document.body.textContent!.split("Say why it stopped").length - 1).toBe(1);
  expect(has('a[href="/tasks/ct-7"]')).toBe(true);
  // Its pull request, checks and other attempts are the change's to say.
  expect(has("[data-change-link]")).toBe(false);
  expect(document.body.textContent).not.toMatch(/(Other|Earlier) runs on/);
  // Its own stations stay: the run page is the only place that draws them.
  expect(has(".cr-journey")).toBe(true);
});

test("before its change is read, an attempt still names it", async () => {
  set({ workflowRuns: { [RUN]: row(RUN, named) } });
  await show();
  expect(document.body.textContent).toContain("Attempt");
  expect(document.body.textContent).not.toMatch(/One attempt|Attempt \d/);
  expect(has("[data-attempt-menu]")).toBe(false);
  expect(q("[data-run-change] a")!.getAttribute("href")).toBe("/changes/chg-1");
});

test("a task that only carried the run is left to the change", async () => {
  set({ workflowRuns: { [RUN]: row(RUN, named) }, tasks: { [TASK]: { _id: TASK, short_id: "ct-7", title: "Stops say why", status: "in_progress", workspace: WS, carrier_of: named.change_id } } });
  await show();
  expect(has('a[href="/changes/chg-1"]')).toBe(true);
  expect(has('a[href="/tasks/ct-7"]')).toBe(false);
});

test("a run with no change record keeps its links and its task's other runs", async () => {
  set({ workflowRuns: { [RUN]: row(RUN), [FIRST]: row(FIRST, stopped) } });
  await show();
  expect(has("[data-run-change]")).toBe(false);
  expect(q("[data-run-subtitle]")!.textContent).toContain("Run of");
  expect(has('a[href^="/changes/"]')).toBe(false);
  expect(has("[data-change-link]")).toBe(true);
  expect(document.body.textContent).toContain("Earlier runs on ct-7");
});

test("the count is a control: every attempt with how it went, one the reader may not see included", async () => {
  set({ workflowRuns: { [RUN]: row(RUN, named) } });
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped", runs: [{ private: true, live: true }, checkingRun(RUN), checkingRun(FIRST, stopped)] });
  await show();
  await mounted!.waitFor(() => has("[data-attempt-menu]"), 3_000);
  expect(document.body.textContent).toContain("Attempt 2 of 3");
  const menu = q("[data-attempt-menu]")!;
  expect(menu.getAttribute("aria-label")).toBe("Other attempts");
  menu.focus();
  const { act } = await import("react");
  await act(async () => { menu.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  await mounted!.waitFor(() => has("[data-attempt]"), 3_000);
  const items = [...document.querySelectorAll<HTMLElement>("[data-attempt]")];
  expect(items.map((i) => i.dataset.attempt)).toEqual(["3", "2", "1"]);
  expect(items[0].textContent).toContain("A private attempt, still going");
  expect(items[0].getAttribute("aria-disabled")).toBe("true");
  expect(items[1].getAttribute("aria-current")).toBe("page");
  expect(items[2].textContent).toMatch(/CI/);
});

test("a stopped attempt says why and goes on from where it stopped, for the person whose run it is", async () => {
  const run = (over: Record<string, unknown> = {}) => row(RUN, { ...named, ...stopped, fail_reason: "Stopped: CI never reported", current_node_id: "ci", stop_station: "ci", node_statuses: [{ node_id: "ci", label: "CI", status: "failed", started_at: CHANGE_NOW - 9e6, completed_at: CHANGE_NOW - 8e6 }], ...over });
  set({ workflowRuns: { [RUN]: run() } });
  await show();
  expect(q("[data-run-report-head]")!.textContent).toContain("CI never reported");
  expect(q("[data-journey-resume]")!.textContent).toBe("Resume at CI");
  expect(has("[data-journey-resume] ~ [data-primary]")).toBe(false);
  await mounted!.unmount();
  set({ workflowRuns: { [RUN]: run({ user_id: fixtureId("other") }) } });
  await show();
  expect(has("[data-journey-resume]")).toBe(false);
});

test("a stopped run with no change offers what it did before changes: no resume its stop does not name, and Ship again", async () => {
  const run = (over: Record<string, unknown> = {}) => row(RUN, { ...stopped, fail_reason: "the runner lost its machine", current_node_id: "review", stop_station: "review", spawner_conversation_id: fixtureId("maker"), node_statuses: [{ node_id: "review", label: "Review", status: "failed", started_at: CHANGE_NOW - 9e6, completed_at: CHANGE_NOW - 8e6 }], ...over });
  set({ workflowRuns: { [RUN]: run() } });
  await show();
  expect([has("[data-journey-resume]"), has("[data-ship-again]")]).toEqual([false, true]);
  await mounted!.unmount();
  set({ workflowRuns: { [RUN]: run(named) } });
  await show();
  expect([q("[data-journey-resume]")?.dataset.journeyResume, has("[data-ship-again]")]).toEqual(["review", false]);
});

test("the sidebar's row for a change's run is Changes, as its crumb says", async () => {
  const { useRailPath } = await import("../../../hooks/usePlace");
  const railOf = async (path: string) => {
    let got: unknown;
    const Probe = () => { got = useRailPath(path); return null; };
    const m = await mountPage("/probe", { "/probe": <Probe /> });
    await m.unmount();
    return got;
  };
  set({ workflowRuns: { [RUN]: row(RUN, named), [FIRST]: row(FIRST) } });
  expect(await railOf(`/workflows/runs/${RUN}`)).toBe("/changes");
  expect(await railOf(`/workflows/runs/${FIRST}`)).toBe(`/workflows/runs/${FIRST}`);
  expect(await railOf("/tasks/ct-1")).toBe("/tasks/ct-1");
});
