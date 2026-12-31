// The changes list as a page, for its mount tests: a server answering every read with nothing until a test says
// otherwise, the store emptied between tests, and what each test reads off the page. Call it once, before anything else
// imports a component.
import { afterEach, beforeEach, expect } from "bun:test";
import { act } from "react";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID, type MountedSurface } from "./missingBackend";
import { changeRow } from "./codeChanges";

export const NOW = Date.now();
export const MIN = 60_000;
export const DAY = 24 * 60 * MIN;
export const WS = `team:${TEAM_ID}`;
export const OTHER = "u_other";
export const row = (n: number, over: Parameters<typeof changeRow>[1] = {}) => changeRow(n, { workspace: WS, user_id: VIEWER_ID, started_at: NOW - DAY, created_at: NOW - DAY + n, updated_at: NOW - n * MIN, ...over });
export const landed = (n: number, at: number, over = {}) => row(n, { landed_at: at, landed_sha: `${n}`.padStart(8, "a"), updated_at: at, ...over });
export const closed = (n: number, at: number) => row(n, { closed_at: at, updated_at: at });
export const run = (n: number, over: Record<string, unknown> = {}) => ({
  _id: `run${n}`.padEnd(32, "0"), workflow_name: "change", workflow_slug: "change", status: "running", user_id: VIEWER_ID, created_at: NOW - 10 * MIN, updated_at: NOW - MIN, project_path: "/src/app",
  current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "running", started_at: NOW - 5 * MIN }], task_id: null, task_short_id: null, task_title: null, pr: null, spawner_conversation_id: null, ...over,
});
export const pull = (number: number, over: Record<string, unknown> = {}) => ({ _id: `pr${number}`.padEnd(32, "0"), number, repository: "acme/app", title: `Pull ${number}`, state: "open", created_at: NOW - DAY, updated_at: NOW - 5 * MIN, head_ref: `b-${number}`, author_github_username: "someone", ...over });

/** Every read answers with nothing, as a new workspace's does. */
const QUIET = {
  "codeChanges:list": [], "codeChanges:standing": [], "codeChanges:finished": { page: [], isDone: true, continueCursor: "" }, "codeChanges:forTask": [], "deployReach:get": null,
  "checkouts:forTeam": [], "deployTargets:view": { targets: [] }, "workflow_runs:shippingRuns": { runs: [], shippers: [] }, "pull_requests:getPRsForTimeline": [],
};

export async function changeListPage() {
  const { mountSurface } = installDom("https://app.test/changes");
  const answers: Record<string, unknown> = {};
  const { refused } = await installMissingBackend({ answers });
  await seedViewer();
  await import("react");
  const { MemoryRouter, useLocation } = await import("react-router");
  const { useInboxStore } = await import("../store/inboxStore");
  const { ShortcutProvider } = await import("../shortcuts/ShortcutProvider");
  const { ChangesEntry } = await import("../app/changes/page");
  const { resetCodeChangeRechecks } = await import("../hooks/useCodeChanges");

  /** Does something to the page and lets it answer: longer than it waits to say there is nothing (useStays). */
  const after = async (what: () => void) => { await act(async () => { what(); await new Promise((r) => setTimeout(r, 70)); }); };
  let at = "";
  function Address() { const l = useLocation(); at = l.pathname + l.search; return null; }
  let page: MountedSurface | null = null;
  const open = async (path = "/changes") => {
    page = await mountSurface(<MemoryRouter initialEntries={[path]}><ShortcutProvider><Address /><ChangesEntry /></ShortcutProvider></MemoryRouter>);
    await after(() => {});
    expect(describeFailures(page)).toBe("");
  };
  const close = async () => { await page?.unmount(); page = null; };
  const $ = (sel: string) => page!.container.querySelector<HTMLElement>(sel);
  const $$ = (sel: string) => [...page!.container.querySelectorAll<HTMLElement>(sel)];

  beforeEach(() => {
    refused.clear();
    resetCodeChangeRechecks();
    for (const k of Object.keys(answers)) delete answers[k];
    Object.assign(answers, QUIET);
    const { clientState } = useInboxStore.getState();
    useInboxStore.setState({
      syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, codeChangeStanding: {}, sessionDecisions: {}, workflowRuns: {}, shippingRuns: {}, shippingShippers: {}, checkouts: {}, deployTargets: {}, deployReach: {}, pullRequests: {}, commits: {}, tasks: {},
      clientState: { ...clientState, ui: { ...(clientState.ui as Record<string, unknown>), active_team_id: TEAM_ID, page_filters: undefined } },
    } as any);
  });
  afterEach(close);

  return {
    answers, refused, useInboxStore, open, close, $, $$,
    address: () => at,
    text: () => page!.text(),
    waitFor: (done: () => boolean, ms?: number) => page!.waitFor(done, ms),
    set: (state: Record<string, unknown>) => after(() => useInboxStore.setState(state as any)),
    press: (el: HTMLElement) => after(() => el.click()),
    pick: (el: HTMLElement, value: string) => after(() => { (el as HTMLSelectElement).value = value; el.dispatchEvent(new Event("change", { bubbles: true })); }),
    inGroup: (id: string) => $$(`[data-change-group="${id}"] .chl-row`).map((r) => r.dataset.changeRow),
  };
}
