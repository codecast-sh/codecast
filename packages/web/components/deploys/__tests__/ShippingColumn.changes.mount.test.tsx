// The Shipping column as changes (docs/architecture/changes.md CH4): one card to a change whichever of its runs, its
// pull request or its record is there, the same track on each, Mine by the record's owner, the change a link names, and
// a server that has no records.
// Run: cd packages/web && bun test --isolate components/deploys/__tests__/ShippingColumn.changes.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID, VIEWER_ID } from "../../../test-helpers/missingBackend";
import { changeRow } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/deploys");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { ShippingColumn } = await import("../ShippingColumn");

const NOW = Date.now();
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const WS = `team:${TEAM_ID}`;
const row = (n: number, over: Parameters<typeof changeRow>[1] = {}) => changeRow(n, { workspace: WS, user_id: VIEWER_ID, started_at: NOW - DAY, updated_at: NOW - n * MIN, ...over });
const run = (id: string, change: ReturnType<typeof row> | null, over: Record<string, unknown> = {}) => ({
  _id: id, workflow_name: "change", workflow_slug: "change", status: "running", user_id: VIEWER_ID, created_at: NOW - 10 * MIN, updated_at: NOW - MIN, project_path: "/src/app",
  change_id: change?._id, change_short_id: change?.short_id, change_title: change?.title, current_node_id: "ci", node_statuses: [{ node_id: "ci", status: "running", started_at: NOW - 5 * MIN }],
  task_id: null, task_short_id: null, task_title: null, pr: null, spawner_conversation_id: null, ...over,
});
const pull = (number: number, over: Record<string, unknown> = {}) => ({ _id: `pr${number}`, number, repository: "acme/app", title: `Pull ${number}`, state: "open", created_at: NOW - DAY, updated_at: NOW, author_github_username: "someone", checks_state: "success", ...over });

let page: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async (records: unknown[], o: { runs?: unknown[]; prs?: unknown[]; mine?: boolean; focus?: unknown; shippers?: unknown[]; pulse?: unknown } = {}) => {
  answers["codeChanges:list"] = records;
  page = await mountSurface(<MemoryRouter><ShippingColumn workspace={WS} runs={(o.runs ?? []) as any} shippers={(o.shippers ?? []) as any} pulse={(o.pulse ?? null) as any} error={false} prs={(o.prs ?? []) as any} landedPrs={new Map()} checkouts={[{ path: "/src/app", repository: "acme/app" }] as any} repositories={["acme/app"]} tagIn={null} now={NOW} me={VIEWER_ID} meLogin="dana" mine={!!o.mine} focus={(o.focus ?? null) as any} onMain={new Map()} /></MemoryRouter>);
  expect(describeFailures(page)).toBe("");
};
const all = (sel: string) => [...page!.container.querySelectorAll<HTMLElement>(sel)];
const runs = () => all("[data-deploy-run]").map((x) => x.dataset.deployRun);
const pulls = () => all("[data-deploy-pr]").map((x) => x.dataset.deployPr);
const rows = () => all("[data-change-row]").map((x) => x.dataset.changeRow);
const count = () => all("[data-deploy-shipping-count]")[0]?.textContent;

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  useInboxStore.setState({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, codeChangeStanding: {}, workflowRuns: {} } as any);
});
afterEach(async () => { await page?.unmount(); page = null; });

test("one card to a change: its newest run, over its earlier run, its pull request and its record", async () => {
  const a = row(1, { title: "Shipped twice", pr_number: 7 });
  const b = row(2, { title: "Up as a pull request", pr_number: 8 });
  const c = row(3, { title: "Only a branch", branch: "only" });
  await show([a, b, c], { runs: [run("old", a, { status: "failed", created_at: NOW - 60 * MIN }), run("new", a)], prs: [pull(7), pull(8), pull(9)] });
  expect(runs()).toEqual(["new"]);
  expect(pulls().sort()).toEqual(["8", "9"]);
  expect(rows()).toEqual(["chg-3"]);
  expect(count()).toBe("4 changes");
  const title = (sel: string) => all(`${sel} .dpp-run-title`)[0]!;
  expect([title("[data-deploy-run]").textContent, title("[data-deploy-run]").getAttribute("href")]).toEqual(["Shipped twice", "/changes/chg-1"]);
  expect([title('[data-deploy-pr="8"]').textContent, title('[data-deploy-pr="8"]').getAttribute("href")]).toEqual(["Up as a pull request", "/changes/chg-2"]);
  expect(title('[data-deploy-pr="9"]').getAttribute("href")).toBe("/pr/acme/app/9");
  // A change with a record draws the shared track; a pull request with none, its own steps.
  expect(all("[data-deploy-run] .chg-pip")).toHaveLength(5);
  expect(all('[data-deploy-pr="8"] .chg-pip')).toHaveLength(5);
  expect(all('[data-deploy-pr="9"] .chg-pip')).toHaveLength(0);
});

test("a run of a change that is on main or closed draws nothing", async () => {
  const on = row(1, { landed_at: NOW - MIN, landed_sha: "fee1dead01" });
  const off = row(2, { closed_at: NOW - MIN });
  await show([on, off], { runs: [run("r1", on), run("r2", off), run("r3", null, { task_short_id: "ct-3", task_title: "No record" })] });
  expect(runs()).toEqual(["r3"]);
  expect(rows()).toEqual([]);
});

test("a change nobody moved in a week folds into Quiet, unless a link names it", async () => {
  const old = row(1, { branch: "old", updated_at: NOW - 9 * DAY });
  await show([old]);
  expect(rows()).toEqual([]);
  const fold = all("[data-deploy-dropped]")[0]!;
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { fold.click(); });
  expect(rows()).toEqual(["chg-1"]);
  await page!.unmount();
  await show([old], { focus: { kind: "branch", name: "old" } });
  expect(rows()).toEqual(["chg-1"]);
});

test("Mine keeps the changes the reader owns, whoever opened the pull request, and the one a link names", async () => {
  const mine = row(1, { pr_number: 7 });
  const other = row(2, { user_id: "u_other", pr_number: 8 });
  const named = row(3, { user_id: "u_other", branch: "named" });
  const prs = [pull(7), pull(8, { author_github_username: "dana" }), pull(9, { author_github_username: "Dana" })];
  await show([mine, other, named, row(4, { user_id: "u_other" })], { prs, mine: true, focus: { kind: "branch", name: "named" } });
  expect(pulls().sort()).toEqual(["7", "9"]);
  expect(rows()).toEqual(["chg-3"]);
  expect(count()).toBe("3 of 5");
});

test("a server with no records draws the runs and pull requests as it always has", async () => {
  await show([], { runs: [run("r1", null, { task_short_id: "ct-3", task_title: "Its task" })], prs: [pull(9)] });
  await page!.unmount();
  delete answers["codeChanges:list"];
  page = await mountSurface(<MemoryRouter><ShippingColumn workspace={WS} runs={[run("r1", null, { task_short_id: "ct-3", task_title: "Its task" })] as any} shippers={[]} error={false} prs={[pull(9)] as any} landedPrs={new Map()} checkouts={[{ path: "/src/app", repository: "acme/app" }] as any} repositories={["acme/app"]} tagIn={null} now={NOW} me={VIEWER_ID} meLogin={null} mine={false} focus={null} onMain={new Map()} /></MemoryRouter>);
  expect(describeFailures(page)).toBe("");
  expect(runs()).toEqual(["r1"]);
  expect(all("[data-deploy-run] .dpp-run-title")[0]!.getAttribute("href")).toBe("/tasks/ct-3");
  expect(pulls()).toEqual(["9"]);
});

test("Mine on a run is its change's owner's, whoever pressed Ship; with no record held, the one who pressed it", async () => {
  const mine = row(1, { title: "Mine, shipped by another" });
  const other = row(2, { user_id: "u_other", title: "Another's, shipped by me" });
  const shippers = [{ run_id: "r1", user_id: "u_other" }, { run_id: "r2", user_id: VIEWER_ID }, { run_id: "r3", user_id: VIEWER_ID }, { run_id: "r4", user_id: "u_other" }].map((x) => ({ ...x, created_at: NOW, spawner_conversation_id: null, merged_sha: null, task_short_id: null }));
  await show([mine, other], { runs: [run("r1", mine, { user_id: "u_other" }), run("r2", other), run("r3", null, { task_short_id: "ct-3" }), run("r4", null, { task_short_id: "ct-4" })], shippers, mine: true });
  expect(runs().sort()).toEqual(["r1", "r3"]);
});

test("a card says one thing: a run gone quiet is not also said to be moving, and its edge is its word's", async () => {
  const c = row(1);
  // The machine running it has not answered for an hour.
  const pulse = (online: boolean) => ({ at: Date.now(), runs: [{ run_id: "r1", session: { conversation_id: "s".repeat(32), running: online, last_active_at: online ? NOW : NOW - 60 * MIN }, machine: { name: "A machine", online, last_seen: online ? NOW : NOW - 60 * MIN } }] });
  const card = () => all("[data-deploy-run]")[0]!;
  await show([c], { runs: [run("r1", c)], pulse: pulse(false) });
  expect(card().dataset.changeStatus).toBe("stalled");
  expect([card().dataset.tone, card().querySelector(".chg-word")!.textContent]).toEqual(["orange", "Stalled"]);
  expect(card().querySelectorAll(".chg-pip")).toHaveLength(5);
  await page!.unmount();
  await show([c], { runs: [run("r1", c)], pulse: pulse(true) });
  expect(card().dataset.changeStatus).toBe("moving");
  const word = card().querySelector<HTMLElement>(".dpc-chip")!;
  expect(card().dataset.tone).toBe(word.dataset.tone);
  expect(word.querySelector(".chg-word")!.textContent).toMatch(/^checking/);
});

test("an open pull request's edge, word and next step come from one read of it", async () => {
  const c = row(1, { pr_number: 7 });
  await show([c], { prs: [pull(7, { review_decision: "APPROVED", mergeable_state: "clean" })] });
  const card = all('[data-deploy-pr="7"]')[0]!;
  const chip = card.querySelector<HTMLElement>(".dpc-chip")!;
  expect(card.dataset.tone).toBe(chip.dataset.tone);
  expect(chip.querySelector(".chg-word")!.textContent).toBe("ready to land");
  expect(card.querySelector("[data-change-next]")!.textContent).toBe("Someone merges it");
});

test("each open change says where it stands, past the first six, or that it is still being read", async () => {
  const many = Array.from({ length: 12 }, (_, i) => row(i + 1, { branch: `b-${i + 1}` }));
  answers["codeChanges:standing"] = undefined;
  await show(many);
  expect(rows()).toHaveLength(12);
  expect(all("[data-change-reading]")).toHaveLength(12);
  await page!.unmount();
  answers["codeChanges:standing"] = many.map((c) => ({ change_id: c._id, run: { ...run("x", c), _id: `x${c.short_id}`.padEnd(32, "0") } }));
  await show(many);
  await page!.waitFor(() => !all("[data-change-reading]").length);
  expect(all("[data-change-row] .chg-word")).toHaveLength(12);
  expect(all("[data-change-row] .chg-pip")).toHaveLength(60);
});

test("a link that names a task by its short id opens the quiet change of it, and shows another person's under Mine", async () => {
  const quiet = row(1, { task_id: "t9", branch: "q", updated_at: NOW - 9 * DAY });
  const other = row(2, { task_id: "t9", user_id: "u_other", branch: "o" });
  answers["codeChanges:forTask"] = [quiet, other];
  await show([quiet, other, row(3, { user_id: "u_other", branch: "x" })], { mine: true, focus: { kind: "task", id: "ct-9" } });
  await page!.waitFor(() => rows().length === 2);
  expect(rows().sort()).toEqual(["chg-1", "chg-2"]);
});
