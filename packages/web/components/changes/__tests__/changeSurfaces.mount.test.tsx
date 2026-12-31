// Every surface that says where a change stands opens the change (docs/architecture/changes.md CH13), mounted over the
// real store with rows as the server sends them: a task's rows in each state, a carrier, a run no change holds, a
// session's Ship panel head, a run card, a Shipping card, a deploy's changes, a pull request and a commit. And with a
// server that has none of these functions, each says what it said before.
// Run: cd packages/web && bun test --isolate components/changes/__tests__/changeSurfaces.mount.test.tsx
import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../test-helpers/missingBackend";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/tasks/x");
const answers: Record<string, unknown> = {};
const { refused } = await installMissingBackend({ answers });
await seedViewer();

const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../store/inboxStore");
const { TaskChanges } = await import("../../tasks/TaskChanges");
const { TaskEvidence } = await import("../../tasks/TaskEvidence");
const { useTaskChangeView, changesReplaceRuns } = await import("../../../hooks/useTaskChangeView");
const { SessionChanges } = await import("../../ship/SessionChanges");
const { RunSubjectId, ShipPanelSubject } = await import("../../ship/RunSubject");
const { ShippingColumn } = await import("../../deploys/ShippingColumn");
const { CarriedChangeRow } = await import("../../deploys/DeployChange");
const { act } = await import("react");
const { fixHref } = await import("../../../lib/tasks/fixHref");
const { indexLanded, useCommitChange, useLandedChanges, usePullChange, useSyncLandedAs } = await import("../../../hooks/useChangeOfCode");
const { changeRowsFor } = await import("../../../lib/deploys/changeRows");
const { runAttemptOf } = await import("../../../hooks/useRunAttempt");
const { flowOrigin } = await import("../../../lib/flowContext");
const { CommitLinks } = await import("../../repo/CommitLinks");

const WS = `team:${TEAM_ID}`;
const TASK = "tsk7".padEnd(32, "0");
const SES = "ses1".padEnd(32, "0");
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const hold = (...rows: Array<{ _id: string }>) => set({ codeChanges: Object.fromEntries(rows.map((r) => [r._id, r])) });
const row = (n: number, over: Parameters<typeof changeRow>[1] = {}) => changeRow(n, { workspace: WS, task_id: TASK, ...over });
const runRow = (id: string, over: Record<string, unknown> = {}) => ({ ...checkingRun(id.padEnd(32, "0")), workspace: WS, task_id: TASK, workflow_slug: "change", ...over });

let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async (node: React.ReactNode) => (mounted = await mountSurface(<MemoryRouter>{node}</MemoryRouter>));
const hrefs = () => [...document.querySelectorAll("a[href]")].map((a) => a.getAttribute("href"));
const q = (sel: string) => document.querySelector(sel);

beforeEach(() => {
  refused.clear();
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, taskEvidence: {} });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

type T = Parameters<typeof useTaskChangeView>[0] & Record<string, unknown>;
function TaskParts({ task }: { task: T }) {
  const view = useTaskChangeView(task);
  return <><p data-view>{`${view.replaces ? "replaces" : "keeps"} ${view.carrier ? "carrier" : "task"}`}</p><TaskChanges view={view} /><TaskEvidence task={task as any} changes={view.replaces ? view.changes : undefined} /></>;
}
const task = (over: Record<string, unknown> = {}) => ({ _id: TASK, short_id: "ct-7", status: "in_progress", ...over }) as T;

test("a task with no change draws no Changes section and keeps its evidence as it was", async () => {
  const m = await show(<TaskParts task={task({ workflow_run_id: "r1", files_changed: ["a.ts"], review_verdict: { verdict: "ship", at: 1, run_id: "r1" } })} />);
  expect(q("[data-task-changes]")).toBeNull();
  expect(q("[data-view]")!.textContent).toBe("keeps task");
  expect(q('[data-task-evidence="filled"]')).not.toBeNull();
  expect(m.text()).toContain("a.ts");
});

test("a server without the functions leaves the changes the store holds, and a task with none its own page", async () => {
  hold(row(1, { title: "Say why it stopped" }));
  await show(<TaskParts task={task()} />);
  expect(q('[data-record-row="chg-1"]')!.textContent).toContain("Say why it stopped");
  // Nothing held says where an open change stands: it is named, and no word is made up.
  expect(q("[data-change-chip]")).toBeNull();
  expect(refused.size).toBeGreaterThan(0);
});

test("a task's changes list newest first, each opening its own page, and take the place of what they hold themselves", async () => {
  answers["codeChanges:forTask"] = [
    row(1, { title: "First pass", landed_at: CHANGE_NOW, landed_sha: SHA, pr_number: 12 }),
    row(2, { title: "Second pass", branch: "fix/two" }),
  ];
  const evidence = { files_changed: ["a.ts"], review_verdict: { verdict: "ship", at: 1, run_id: "r1" }, verification_evidence: "Ran it twice" };
  const m = await show(<TaskParts task={task(evidence)} />);
  await m.waitFor(() => !!q("[data-record-row]"), 2_000);
  expect([...document.querySelectorAll("[data-record-row]")].map((a) => a.getAttribute("href"))).toEqual(["/changes/chg-2", "/changes/chg-1"]);
  expect(q("[data-view]")!.textContent).toBe("replaces task");
  expect(m.text()).toContain("fix/two");
  expect(m.text()).toContain("#12");
  // The landed one says so from its record alone, with no track of stages nobody read.
  expect(q('[data-record-row="chg-1"] [data-change-end]')).not.toBeNull();
  expect(m.text()).not.toContain("a.ts");
  expect(m.text()).toContain("Ran it twice");
});

test("a verdict given to the task itself stays, and the evidence section is left out when nothing is left in it", async () => {
  hold(row(1, { landed_at: CHANGE_NOW, landed_sha: SHA }));
  await show(<TaskParts task={task({ review_verdict: { verdict: "ship", at: 1, note: "Read by hand" } })} />);
  expect(document.body.textContent).toContain("Read by hand");
  await mounted!.unmount();
  await show(<TaskParts task={task({ review_verdict: { verdict: "ship", at: 1, note: "Read by a run", run_id: "r1" } })} />);
  expect(q("[data-task-evidence]")).toBeNull();
});

test("a pull request no listed change holds is still on the task", async () => {
  hold(row(1, { landed_at: CHANGE_NOW, landed_sha: SHA, pr_number: 12 }));
  const evidence = (n: number) => set({ taskEvidence: { [TASK]: { _id: TASK, stations: [], docs: [], images: [], pr_url: `https://github.com/acme/app/pull/${n}` } } });
  evidence(12);
  await show(<TaskParts task={task()} />);
  expect(hrefs()).not.toContain("https://github.com/acme/app/pull/12");
  await mounted!.unmount();
  evidence(13);
  await show(<TaskParts task={task()} />);
  expect(hrefs()).toContain("https://github.com/acme/app/pull/13");
});

test("a live run no change holds keeps the task's flow on the page; an ended one is listed under the changes", async () => {
  hold(row(1, { landed_at: CHANGE_NOW, landed_sha: SHA }));
  const live = runRow("ra");
  set({ workflowRuns: { [live._id]: live } });
  await show(<TaskParts task={task({ workflow_run_id: live._id })} />);
  expect(q("[data-view]")!.textContent).toBe("keeps task");
  expect(q('[data-record-row="chg-1"]')).not.toBeNull();
  await mounted!.unmount();

  const ended = { ...live, status: "failed", fail_reason: "Stopped: CI" };
  set({ workflowRuns: { [ended._id]: ended } });
  await show(<TaskParts task={task({ workflow_run_id: ended._id })} />);
  expect(q("[data-view]")!.textContent).toBe("replaces task");
  expect(q('[data-task-loose-runs="1"]')).not.toBeNull();
  expect(hrefs()).toContain(`/workflows/runs/${ended._id}`);
});

test("which runs hold the flow on the page", () => {
  const live = runRow("ra") as any;
  expect(changesReplaceRuns([], [live], live._id)).toBe(false);
  const listed = [{ _id: "c" }];
  expect(changesReplaceRuns(listed, [], null)).toBe(true);
  expect(changesReplaceRuns(listed, [live], live._id)).toBe(false);
  expect(changesReplaceRuns(listed, [live], null)).toBe(false);
  expect(changesReplaceRuns(listed, [{ ...live, change_id: "c" }], live._id)).toBe(true);
  // A change the list does not hold stands for nothing here.
  expect(changesReplaceRuns(listed, [{ ...live, change_id: "private" }], live._id)).toBe(false);
  // Another live run beside the task's own (an eval, say) is listed; it does not hold the page.
  expect(changesReplaceRuns(listed, [live], "another")).toBe(true);
});

test("a carrier leads with the change it names, though the change names no task", async () => {
  const change = changeRow(4, { workspace: WS, title: "Carried" });
  answers["codeChanges:get"] = changeAnswer(4, { workspace: WS, title: "Carried", runs: [checkingRun("r1")] });
  const m = await show(<TaskParts task={task({ carrier_of: change._id })} />);
  await m.waitFor(() => !!q("[data-record-row]"), 2_000);
  expect(q("[data-view]")!.textContent).toBe("replaces carrier");
  expect(q('[data-record-row="chg-4"]')!.getAttribute("href")).toBe("/changes/chg-4");
  expect(q("[data-change-chip]")).not.toBeNull();
});

test("a carrier of a change the reader may not see stays the task it was", async () => {
  answers["codeChanges:get"] = null;
  await show(<TaskParts task={task({ carrier_of: "c".repeat(32) })} />);
  expect(q("[data-view]")!.textContent).toBe("keeps task");
  expect(q("[data-task-changes]")).toBeNull();
});

test("the Ship panel's head opens the change; a run with none keeps its task and its own page", async () => {
  await show(<ShipPanelSubject run={{ _id: "r1", task_short_id: "ct-7", task_title: "Task", change_short_id: "chg-3", change_title: "Say why" }} />);
  expect(hrefs()).toEqual(["/changes/chg-3"]);
  expect(document.body.textContent).toContain("Say why");
  await mounted!.unmount();
  await show(<ShipPanelSubject run={{ _id: "r1", task_short_id: "ct-7", task_title: "Task" }} />);
  expect(hrefs()).toEqual(["/tasks/ct-7", "/workflows/runs/r1"]);
  await mounted!.unmount();
  await show(<><RunSubjectId className="x" run={{ change_short_id: "chg-3" }} /><RunSubjectId className="x" run={{ task_short_id: "ct-7" }} /><RunSubjectId className="x" run={{}} /></>);
  expect(hrefs()).toEqual(["/changes/chg-3", "/tasks/ct-7"]);
});

test("the session's other changes are under its run, less the one the head names", async () => {
  answers["codeChanges:forConversation"] = [row(1, { title: "Named above" }), row(2, { title: "A pass it wrote part of" })];
  const m = await show(<SessionChanges conversationId={SES} except={["chg-1"]} />);
  await m.waitFor(() => !!q("[data-session-changes]"), 2_000);
  expect(hrefs()).toEqual(["/changes/chg-2"]);
  await m.unmount();
  answers["codeChanges:forConversation"] = [row(1)];
  await show(<SessionChanges conversationId={SES} except={["chg-1"]} />);
  expect(q("[data-session-changes]")).toBeNull();
});

// ── Deploys ──────────────────────────────────────────────────────────────────

const NOW = CHANGE_NOW;
const ship = (id: string, over: Record<string, unknown> = {}) => ({
  ...runRow(id), task_id: `t-${id}`, task_short_id: `ct-${id}`, task_title: `Task ${id}`, workflow_label: null, current_node_label: "CI", pr: null, fail_reason: null, gate_prompt: null,
  gate_decision_short_id: null, gate_decision_status: null, spawner_conversation_id: null, primary_conversation_id: null, project_path: "/w/app", created_at: NOW - 60_000, updated_at: NOW - 30_000, ...over,
}) as any;
const column = (over: Record<string, unknown> = {}) => (
  <ShippingColumn {...({ runs: [], shippers: [], error: false, prs: [], landedPrs: new Map(), checkouts: [{ path: "/w/app", repository: "acme/app" }], repositories: ["acme/app"], tagIn: null, now: NOW, me: "u_me", meLogin: null, mine: false, focus: null, onMain: new Map(), ...over } as any)} />
);
const opens = (sel: string) => q(`${sel} .dpp-run-title`)!.getAttribute("href");

test("a Shipping card names its change, opens it and draws its track; one with no record keeps its task and its flow's steps", async () => {
  hold(row(1, { title: "Say why" }));
  const m = await show(column({ runs: [ship("a", { change_id: row(1)._id, change_short_id: "chg-1", change_title: "Say why" }), ship("b"), ship("c", { change_id: "gone", change_short_id: "chg-9", change_title: "Not held here" })] }));
  const [a, b, c] = ["a", "b", "c"].map((id) => `[id="ship-${id.padEnd(32, "0")}"]`);
  expect(opens(a)).toBe("/changes/chg-1");
  expect(q(`${a} [data-deploy-change-track]`)).not.toBeNull();
  expect(q(`${a} .dpp-stepper`)).toBeNull();
  expect(opens(b)).toBe("/tasks/ct-b");
  expect(q(`${b} .dpp-stepper`)).not.toBeNull();
  expect(opens(c)).toBe("/changes/chg-9");
  expect(q(`${c} .dpp-stepper`)).not.toBeNull();
  // The record its card stands for is not listed again.
  expect(q("[data-deploy-open-changes]")).toBeNull();
  expect(m.text()).toContain("3 changes");
});

test("an open pull request a record holds opens the change; one nothing holds opens its page", async () => {
  hold(row(1, { title: "Say why", pr_number: 12 }));
  const pr = (number: number) => ({ _id: `p${number}`, repository: "Acme/app", number, title: `PR ${number}`, state: "open", created_at: NOW - 1000 });
  await show(column({ prs: [pr(12), pr(13)] }));
  expect(opens("#pr-12")).toBe("/changes/chg-1");
  expect(q("#pr-12")!.textContent).toContain("Say why");
  expect(opens("#pr-13")).toBe("/pr/Acme/app/13");
});

const LOOSE = "c".repeat(40);
const carriedCommit = (sha: string, over: Record<string, unknown> = {}) => ({ sha, subject: "s", pr: null, branch: null, session: null, tasks: [], insertions: 2, deletions: 1, ...over });
const carriedList = { commits: [carriedCommit(LOOSE), carriedCommit(SHA, { session: "me" }), carriedCommit("b".repeat(40))] } as any;

test("a deploy card's Changes view: each change once with its lines, then the commits none holds, which open in place", async () => {
  const changeOf = indexLanded([row(1, { title: "Say why", landed_sha: SHA, landed_shas: [SHA, "b".repeat(40)] })]);
  const rows = changeRowsFor(carriedList, "acme/app", (id) => id === "me", changeOf, () => true);
  expect(rows.map((r) => [r.key, r.commits, r.insertions, r.mine])).toEqual([["chg-1", 2, 4, true], ["no-change", 1, 2, false]]);
  let pressed = 0;
  await show(<>{rows.map((r) => <CarriedChangeRow key={r.key} row={r} onToggle={() => { pressed++; }} />)}</>);
  expect(hrefs()).toEqual(["/changes/chg-1"]);
  const loose = q("[data-deploy-loose]") as HTMLButtonElement;
  expect(loose.textContent).toBe("1 commit not in a change");
  expect(loose.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { loose.click(); });
  expect(pressed).toBe(1);
});

function Carried({ list }: { list: any }) {
  const changeOf = useLandedChanges();
  const { state, asked } = useSyncLandedAs("acme/app", list.commits.map((c: any) => c.sha));
  return <div data-read={state}>{changeRowsFor(list, "acme/app", () => false, changeOf, asked).map((r) => <CarriedChangeRow key={r.key} row={r} />)}</div>;
}
test("a landing the list does not hold is asked for by its commits; until an answer nothing says a commit is in no change", async () => {
  // A server without the function: the commits are counted, and nothing is claimed of them.
  await show(<Carried list={carriedList} />);
  expect(document.body.textContent).toContain("3 commits");
  expect(document.body.textContent).not.toContain("not in a change");
  await mounted!.unmount();
  answers["codeChanges:landedAs"] = [row(1, { title: "Say why", landed_at: CHANGE_NOW, landed_sha: SHA, landed_shas: [SHA, "b".repeat(40)] })];
  const m = await show(<Carried list={carriedList} />);
  await m.waitFor(() => hrefs().length > 0, 2_000);
  expect(hrefs()).toEqual(["/changes/chg-1"]);
  expect(m.text()).toContain("1 commit not in a change");
});

test("one commit in two workspaces' records is the change of the workspace that speaks", () => {
  const mine = row(1, { landed_sha: SHA, landed_at: CHANGE_NOW }), theirs = row(2, { landed_sha: SHA, landed_at: CHANGE_NOW, workspace: "user:u_me" });
  expect(indexLanded([theirs, mine], mine.workspace)(SHA)?.short_id).toBe("chg-1");
  expect(indexLanded([theirs, mine], "user:u_me")(SHA)?.short_id).toBe("chg-2");
});

// ── A pull request, a commit, a run ──────────────────────────────────────────

function Code({ run }: { run?: { change_short_id: string } }) {
  return <p>{`${usePullChange("Acme/App", 12, run)} ${useCommitChange("acme/app", SHA.slice(0, 10))} ${useCommitChange("acme/app", "9".repeat(40), 12)} ${useCommitChange("acme/other", SHA)}`}</p>;
}

test("a pull request and a commit find their change: this workspace's record, else the run's, else none", async () => {
  hold(row(1, { workspace: "user:u_me", pr_number: 12, created_at: NOW + 5 }), row(2, { pr_number: 12 }), row(3, { landed_sha: SHA }));
  expect((await show(<Code />)).text()).toBe("chg-2 chg-3 chg-2 null");
  await mounted!.unmount();
  // The open one on a pull request before a newer one a person dropped.
  hold(row(2, { pr_number: 12 }), row(4, { pr_number: 12, closed_at: CHANGE_NOW, created_at: NOW + 5 }), row(3, { landed_sha: SHA }));
  expect((await show(<Code />)).text()).toBe("chg-2 chg-3 chg-2 null");
  await mounted!.unmount();
  hold();
  expect((await show(<Code run={{ change_short_id: "chg-8" }} />)).text()).toBe("chg-8 null null null");
  await mounted!.unmount();
  await show(<CommitLinks repository="acme/app" joins={{}} change="chg-3" />);
  expect(hrefs()).toContain("/changes/chg-3");
  await mounted!.unmount();
  expect((await show(<CommitLinks repository="acme/app" joins={{}} />)).text()).toBe("");
});

test("a run reads as one attempt at its change, and its flow strip starts from the change", () => {
  const change = changeAnswer(1, { title: "Say why", runs: [checkingRun("r2", { created_at: 2 }), checkingRun("r1", { created_at: 1 })] });
  expect(runAttemptOf({ _id: "r2", change_short_id: "chg-1" }, change)).toMatchObject({ change: "chg-1", title: "Say why", n: 2, of: 2 });
  // One this reader may not open still counts.
  expect(runAttemptOf({ _id: "r1", change_short_id: "chg-1" }, { ...change, runs: [{ private: true, live: true }, ...change.runs!] })).toMatchObject({ n: 1, of: 3 });
  expect(runAttemptOf({ _id: "r9", change_short_id: "chg-1", change_title: "Named by the run" }, undefined)).toEqual({ change: "chg-1", title: "Named by the run", n: null, of: null, all: [] });
  expect(runAttemptOf({ _id: "r1" }, change)).toBeNull();
  expect(flowOrigin({ task_short_id: "ct-7", change_short_id: "chg-1", change_title: "Say why" }).map((o) => o.href)).toEqual(["/changes/chg-1"]);
  expect(flowOrigin({ task_short_id: "ct-7" }).map((o) => o.href)).toEqual(["/tasks/ct-7"]);
});

test("a problem's fix opens its change while it runs, when it failed and once it shipped; with none, what it opened before", () => {
  const change = { _id: "r1", change_short_id: "chg-1" };
  expect([fixHref(change), fixHref(change, "sd-9")]).toEqual(["/changes/chg-1", "/changes/chg-1"]);
  expect([fixHref({ _id: "r1" }), fixHref({ _id: "r1" }, "sd-9")]).toEqual(["/workflows/runs/r1", "/decisions/sd-9"]);
});
