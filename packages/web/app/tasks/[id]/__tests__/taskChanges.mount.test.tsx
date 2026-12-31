// The whole task page with and without code changes (docs/architecture/changes.md CH13), over the real store: a task
// with none keeps the page it had; one with changes lists them where its flow blocks stood; a carrier leads with what it
// carried and folds its own record, open from the start when a person had written on it.
// Run: cd packages/web && bun test --isolate 'app/tasks/[id]/__tests__/taskChanges.mount.test.tsx'
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../../../test-helpers/missingBackend";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/tasks/ct-7");
const answers: Record<string, unknown> = {};
await installMissingBackend({ answers });
await seedViewer();
// Blocks with their own tests: here only whether the page draws them.
const real = async (path: string) => ({ ...(await import(path)) });
const chip = await real("../../../../components/tasks/StationStrip");
mock.module("../../../../components/tasks/StationStrip", () => ({ ...chip, TaskLineChip: () => <i data-old="chip" /> }));
const story = await real("../../../../components/tasks/TaskLineStory");
mock.module("../../../../components/tasks/TaskLineStory", () => ({ ...story, TaskLineStory: () => <i data-old="story" />, TaskRunPanel: () => <i data-old="run" /> }));
const flow = await real("../../../../components/FlowContext");
mock.module("../../../../components/FlowContext", () => ({ ...flow, FlowContext: () => <i data-old="flow" /> }));
const editor = await real("../../../../components/editor/DocEditor");
mock.module("../../../../components/editor/DocEditor", () => ({ ...editor, DocEditor: () => <i data-description /> }));

const { act } = await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../../../store/inboxStore");
const { TaskDetailContent } = await import("../page");

const WS = `team:${TEAM_ID}`;
const TASK = "tsk7".padEnd(32, "0");
const RUN = "run1".padEnd(32, "0");
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
const open = async (task: Record<string, unknown> = {}, changes: Array<{ _id: string }> = []) => {
  set({
    tasks: { [TASK]: { _id: TASK, short_id: "ct-7", title: "A task", status: "in_progress", priority: "medium", workspace: WS, team_id: TEAM_ID, user_id: "u_me", created_at: CHANGE_NOW, updated_at: CHANGE_NOW, workflow_run_id: RUN, ...task } },
    codeChanges: Object.fromEntries(changes.map((c) => [c._id, c])),
  });
  mounted = await mountSurface(<MemoryRouter><TaskDetailContent taskId={TASK} /></MemoryRouter>);
};
const old = () => [...document.querySelectorAll("[data-old]")].map((e) => e.getAttribute("data-old"));
const q = (sel: string) => document.querySelector(sel);

beforeEach(() => {
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {}, taskEvidence: {}, taskComments: {} });
});
afterEach(async () => { await mounted?.unmount(); mounted = null; });

test("a task with no change keeps every block of its page", async () => {
  await open();
  expect(old()).toEqual(["chip", "story", "flow", "run"]);
  expect(q("[data-task-changes]")).toBeNull();
  expect(q("[data-task-evidence]")).not.toBeNull();
  expect(q("[data-description]")).not.toBeNull();
});

test("its changes take the place of the flow blocks and nothing else", async () => {
  const run = { ...checkingRun(RUN), workspace: WS, task_id: TASK, change_id: changeRow(1)._id, change_short_id: "chg-1" };
  set({ workflowRuns: { [RUN]: run } });
  await open({}, [changeRow(1, { workspace: WS, task_id: TASK, title: "Say why it stopped" })]);
  expect(old()).toEqual([]);
  expect(q('[data-record-row="chg-1"]')!.getAttribute("href")).toBe("/changes/chg-1");
  expect(q("[data-description]")).not.toBeNull();
  expect(q("[data-problem-record]")).toBeNull();
});

test("a run going on now that no change holds keeps its flow beside the changes", async () => {
  set({ workflowRuns: { [RUN]: { ...checkingRun(RUN), workspace: WS, task_id: TASK } } });
  await open({}, [changeRow(1, { workspace: WS, task_id: TASK })]);
  expect(old()).toEqual(["chip", "story", "flow", "run"]);
  expect(q('[data-record-row="chg-1"]')).not.toBeNull();
});

test("a live run whose change is not listed keeps the flow; a finished one is listed under the changes", async () => {
  const run = { ...checkingRun(RUN), workspace: WS, task_id: TASK, change_id: changeRow(9)._id, change_short_id: "chg-9" };
  answers["codeChanges:forTask"] = [changeRow(1, { workspace: WS, task_id: TASK })];
  set({ workflowRuns: { [RUN]: run } });
  await open({}, [changeRow(1, { workspace: WS, task_id: TASK })]);
  expect(old()).toEqual(["chip", "story", "flow", "run"]);
  await mounted!.unmount();
  set({ workflowRuns: { [RUN]: { ...run, status: "failed", fail_reason: "Stopped: CI" } } });
  await open({}, [changeRow(1, { workspace: WS, task_id: TASK })]);
  expect(old()).toEqual([]);
  expect(q('[data-task-loose-runs="1"]')).not.toBeNull();
});

test("a run that names a change holds one row's place from the first paint, and the row takes it", async () => {
  answers["codeChanges:forTask"] = undefined;
  set({ workflowRuns: { [RUN]: { ...checkingRun(RUN), workspace: WS, task_id: TASK, change_id: changeRow(1)._id, change_short_id: "chg-1" } } });
  await open();
  expect(old()).toEqual([]);
  expect(q("[data-record-row-place]")).not.toBeNull();
  await act(async () => { set({ codeChanges: { [changeRow(1)._id]: changeRow(1, { workspace: WS, task_id: TASK }) } }); });
  expect(q("[data-record-row-place]")).toBeNull();
  expect(q('[data-record-row="chg-1"]')).not.toBeNull();
  expect(old()).toEqual([]);
});

test("a read that cannot answer falls back to the task's own blocks", async () => {
  set({ workflowRuns: { [RUN]: { ...checkingRun(RUN), workspace: WS, task_id: TASK, change_id: changeRow(1)._id, change_short_id: "chg-1" } } });
  await open();
  expect(old()).toEqual(["chip", "story", "flow", "run"]);
  expect(q("[data-record-row-place]")).toBeNull();
});

const comment = (id: string, over: Record<string, unknown> = {}) => ({ _id: id, task_id: TASK, author: "A person", author_user_id: "u_me", text: "A note", created_at: CHANGE_NOW, ...over });
const thread = (...comments: unknown[]) => set({ taskComments: { [TASK]: { _id: TASK, comments, updated_at: CHANGE_NOW } } });
const foldOpen = () => q("[data-problem-record] button")!.getAttribute("aria-expanded");
const carried = async (over: Record<string, unknown> = {}) => {
  answers["codeChanges:get"] = changeAnswer(4, { workspace: WS, title: "Carried" });
  await open({ carrier_of: changeRow(4)._id, ...over }, [changeRow(4, { workspace: WS, title: "Carried" })]);
};

test("a carrier's fold is settled as the page opens: a person's comment opens it, a session's does not", async () => {
  thread(comment("c1", { conversation_id: "conv", author: "Session" }));
  await carried();
  expect(foldOpen()).toBe("false");
  await mounted!.unmount();
  thread(comment("c1"));
  await carried();
  expect(foldOpen()).toBe("true");
  expect(q('[data-record-row="chg-4"]')).not.toBeNull();
});

test("comments that arrive after the page opened move nothing, and what is open keeps its nodes", async () => {
  await carried();
  await act(async () => { thread(comment("c1")); });
  expect(foldOpen()).toBe("false");
  await act(async () => { (q("[data-problem-record] button") as HTMLButtonElement).click(); });
  const editorNode = q("[data-description]");
  expect(editorNode).not.toBeNull();
  // Posting from inside the open fold.
  await act(async () => { thread(comment("c1"), comment("c2")); });
  expect(q("[data-description]")).toBe(editorNode);
  expect(foldOpen()).toBe("true");
});

test("a carrier's page is headed by its change and names itself by its id", async () => {
  await carried({ title: "Carried" });
  expect(q("[data-task-carried]")).not.toBeNull();
  expect(document.body.textContent!.split("Carried").length - 1).toBe(1);
  expect(q("[data-problem-record] button")!.textContent).toContain("Task ct-7");
});

test("a carrier whose change cannot be read is the task it was, with the record it showed", async () => {
  answers["codeChanges:get"] = null;
  await open({ carrier_of: changeRow(4)._id });
  await mounted!.waitFor(() => !!q("[data-description]"), 2_000);
  expect(q("[data-problem-record]")).toBeNull();
  expect(old()).toEqual(["chip", "story", "flow", "run"]);
});

test("a carrier leads with what it carried, its own record a press away", async () => {
  answers["codeChanges:get"] = changeAnswer(4, { workspace: WS, title: "Carried" });
  await open({ carrier_of: changeRow(4)._id }, [changeRow(4, { workspace: WS, title: "Carried" })]);
  expect(q('[data-record-row="chg-4"]')).not.toBeNull();
  expect(q("[data-description]")).toBeNull();
  const fold = q("[data-problem-record] button")!;
  expect(fold.getAttribute("aria-expanded")).toBe("false");
  await act(async () => { (fold as HTMLButtonElement).click(); });
  expect(q("[data-description]")).not.toBeNull();
  expect(old()).toEqual([]);
});
