// The changes feeders and readers over a server that answers by name, and over one that has none of these functions yet
// (test-helpers/missingBackend): the sync host feeds the list and a follower window does not; `chg-N` in a message asks
// for its own change alone and says nothing until it is read; a refused change leaves the window; and with no server
// function at all, everything the store holds still draws.
// Run: cd packages/web && bun test --isolate hooks/__tests__/useCodeChanges.test.tsx
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { describeFailures, installDom, installMissingBackend, seedViewer, TEAM_ID } from "../../test-helpers/missingBackend";
import { changeAnswer, changeRow, checkingRun } from "../../test-helpers/codeChanges";

const { mountSurface } = installDom("https://app.test/conversation/x");
const answers: Record<string, unknown> = {};
const { refused } = await installMissingBackend({ answers });
await seedViewer();

/** Every live subscription to a codeChanges function, by name and args. */
const asked = new Set<string>();
const { getFunctionName } = await import("convex/server");
const real = { ...(await import("../useQueryNoThrow")) };
mock.module("../useQueryNoThrow", () => ({
  ...real,
  useQueryNoThrow: (ref: any, args: any, opts: any) => {
    const name = getFunctionName(ref);
    if (args !== "skip" && name.startsWith("codeChanges:")) asked.add(`${name} ${JSON.stringify(args)}`);
    return real.useQueryNoThrow(ref, args, opts);
  },
}));

await import("react");
const { MemoryRouter } = await import("react-router");
const { useInboxStore } = await import("../../store/inboxStore");
const { useCodeChange, useCodeChangeLifecycle, useCodeChanges, useMoreCodeChanges, useSessionCodeChanges, useSyncCodeChanges, useTaskCodeChanges } = await import("../useCodeChanges");
const { useRepoChanges } = await import("../useRepoChanges");
const { useEntityResolution } = await import("../../lib/entityDisplay");

const WS = `team:${TEAM_ID}`;
const TASK = "tsk7".padEnd(32, "0");
const set = (state: Record<string, unknown>) => useInboxStore.setState(state as any);
const st = () => useInboxStore.getState() as any;
const mount = (node: React.ReactNode) => mountSurface(<MemoryRouter>{node}</MemoryRouter>);

function List() {
  useSyncCodeChanges();
  return <ul>{useCodeChanges().map((c) => <li key={c._id}>{c.title}</li>)}</ul>;
}
function One({ of, feed }: { of: string; feed?: boolean }) {
  const { change, refused: no } = useCodeChange(of, { feed });
  const lifecycle = useCodeChangeLifecycle(of, { feed });
  return <p>{`${change?.title ?? "none"} | ${no ? "refused" : "open"} | ${lifecycle ? `${lifecycle.now.stage}:${lifecycle.now.state}` : "plain"}`}</p>;
}
function Pill({ id }: { id: string }) {
  const e = useEntityResolution(id, "change");
  return <p>{`${e.fullLabel} -> ${e.href}${e.denied ? " denied" : ""}`}</p>;
}
function Repo() {
  return <ul>{useRepoChanges("acme/app").changes.map((c) => <li key={c.key}>{`${c.key} ${c.lifecycle.now.stage}`}</li>)}</ul>;
}
function Joined() {
  return <p>{`task ${useTaskCodeChanges(TASK).changes.map((c) => c.short_id)}; session ${useSessionCodeChanges("ses1".padEnd(32, "0")).changes.map((c) => c.short_id)}`}</p>;
}

beforeEach(() => {
  asked.clear();
  refused.clear();
  for (const k of Object.keys(answers)) delete answers[k];
  set({ syncRole: "solo", pending: {}, codeChanges: {}, codeChangeDetails: {}, workflowRuns: {} });
});
let mounted: Awaited<ReturnType<typeof mountSurface>> | null = null;
const show = async (node: React.ReactNode) => (mounted = await mount(node));
afterEach(async () => { await mounted?.unmount(); mounted = null; });

test("the host feeds the workspace's list; a follower reads the rows it was sent and asks for nothing", async () => {
  answers["codeChanges:list"] = [changeRow(1, { workspace: WS, title: "Say why" }), changeRow(2, { workspace: "team:other", title: "Elsewhere" })];
  const host = await show(<List />);
  expect(host.text()).toBe("Say why");
  expect([...asked]).toEqual([`codeChanges:list {"workspace":"${WS}"}`]);
  await host.unmount();

  asked.clear();
  set({ syncRole: "follower", codeChanges: { x: { ...changeRow(3, { workspace: WS, title: "From the host" }), _id: "x" } } });
  expect((await show(<List />)).text()).toBe("From the host");
  expect([...asked]).toEqual([]);
});

test("a pill asks for its own change alone, however many draw it, and is named by the store before the answer", async () => {
  set({ codeChanges: { [changeRow(1)._id]: changeRow(1, { workspace: WS, title: "Say why" }) } });
  const cold = await show(<Pill id="chg-1" />);
  expect(cold.text()).toBe("Say why -> /changes/chg-1");
  await cold.unmount();

  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, title: "Say why it stopped" });
  const live = await show(<><Pill id="chg-1" /><Pill id="CHG-1" /><One of="chg-1" /></>);
  expect(live.text()).toContain("Say why it stopped -> /changes/chg-1");
  expect([...asked]).toEqual(['codeChanges:get {"ref":"chg-1"}']);
});

test("a follower reads its own opened change", async () => {
  set({ syncRole: "follower" });
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, runs: [checkingRun("r1")] });
  expect((await show(<One of="chg-1" />)).text()).toBe("Change 1 | open | check:active");
});

test("a change the reader may not see leaves the window, and its pill says so", async () => {
  const row = changeRow(1, { workspace: WS });
  set({ codeChanges: { [row._id]: row } });
  answers["codeChanges:get"] = null;
  const m = await show(<><One of="chg-1" /><Pill id="chg-1" /></>);
  await m.waitFor(() => !st().codeChanges[row._id], 2_000);
  expect(st().codeChanges[row._id]).toBeUndefined();
  expect(m.text()).toBe("none | refused | plainchg-1 -> /changes/chg-1 denied");
});

test("the changes of a task by the record's link, and of a session by the server's answer", async () => {
  answers["codeChanges:forTask"] = [changeRow(1, { task_id: TASK })];
  answers["codeChanges:forConversation"] = [changeRow(2)];
  expect((await show(<Joined />)).text()).toBe("task chg-1; session chg-2");
});

test("a repository's list draws a record with its run, once", async () => {
  answers["codeChanges:list"] = [changeRow(1, { workspace: WS, branch: "say-why" })];
  set({ workflowRuns: { r1: { ...checkingRun("r1"), change_id: changeRow(1)._id, workspace: WS } } });
  const m = await show(<Repo />);
  expect(m.text()).toBe("change:chg-1 check");
});

test("a closed page's read does not outlive the run the inbox feeds", async () => {
  const id = changeRow(1)._id;
  answers["codeChanges:list"] = [changeRow(1, { workspace: WS, branch: "say-why" })];
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, branch: "say-why", runs: [checkingRun("r1")] });
  const useStates = () => useRepoChanges("acme/app").changes.map((c) => `${c.lifecycle.now.stage}:${c.lifecycle.now.state}`).join();
  function Board({ open }: { open: boolean }) {
    return <><p>{useStates()}</p>{open ? <One of="chg-1" /> : null}</>;
  }
  const open = await show(<Board open />);
  expect(open.text()).toContain("check:activeChange 1");
  await open.unmount();
  expect(st().codeChangeDetails[id].runs).toHaveLength(1);
  // Nothing says what its run does now: not what it did when the page closed.
  const shut = await show(<Board open={false} />);
  expect(shut.text()).toBe("check:unknown");
  await shut.unmount();
  set({ workflowRuns: { r1: { ...checkingRun("r1", { status: "failed", fail_reason: "CI failed" }), change_id: id, workspace: WS } } });
  expect((await show(<Board open={false} />)).text()).toBe("check:failed");
});

test("a server with none of these functions: what the store holds still draws, and nothing falls over", async () => {
  const row = changeRow(1, { workspace: WS, title: "Say why", landed_at: 5, landed_sha: "ddddddd4444", task_id: TASK });
  set({ codeChanges: { [row._id]: row } });
  const m = await show(<><List /><One of="chg-1" /><One of="chg-9" /><Pill id="chg-1" /><Pill id="chg-9" /><Joined /><Repo /></>);
  expect([...refused].filter((n) => n.startsWith("codeChanges:")).sort()).toEqual(["codeChanges:forConversation", "codeChanges:forTask", "codeChanges:get", "codeChanges:list"]);
  if (m.caught.length || m.uncaught.length) throw new Error(describeFailures(m));
  expect(m.text()).toContain("Say why | open | ");
  expect(m.text()).toContain("none | open | plain");
  expect(m.text()).toContain("chg-9 -> /changes/chg-9");
  expect(m.text()).toContain("task chg-1; session");
});

test("older shipped changes come a page at a time, and a page that fails is asked for again", async () => {
  let paging: ReturnType<typeof useMoreCodeChanges> | null = null;
  function More() {
    paging = useMoreCodeChanges("shipped", WS as any);
    return <ul>{useCodeChanges().map((c) => <li key={c._id}>{c.short_id}</li>)}</ul>;
  }
  const { act } = await import("react");
  const m = await show(<More />);
  const more = () => act(async () => { await paging!.more(); });
  await more();
  expect([paging!.failed, paging!.loading, paging!.done, m.text()]).toEqual([true, false, false, ""]);
  answers["codeChanges:finished"] = { page: [changeRow(1, { workspace: WS, landed_at: 5 })], isDone: false, continueCursor: "one" };
  await more();
  expect([paging!.failed, paging!.done, m.text()]).toEqual([false, false, "chg-1"]);
  answers["codeChanges:finished"] = { page: [changeRow(2, { workspace: WS, landed_at: 4 })], isDone: true, continueCursor: "two" };
  await more();
  expect(paging!.done).toBe(true);
  expect(m.text()).toContain("chg-2");
  // Nothing is left to ask for.
  answers["codeChanges:finished"] = { page: [changeRow(3, { workspace: WS })], isDone: true, continueCursor: "three" };
  await more();
  expect(m.text()).not.toContain("chg-3");
});

test("a page that holds the run's graph says more of it than the row does, for that run alone", async () => {
  answers["codeChanges:get"] = changeAnswer(1, { workspace: WS, runs: [checkingRun("r1")] });
  const facts = { state: "reviewing", stage: "check", live: true } as const;
  function Said({ run }: { run: string }) {
    return <p>{useCodeChangeLifecycle("chg-1", { spoken: { run_id: run, facts } })?.now.word}</p>;
  }
  const m = await show(<><Said run="r1" /><Said run="r0" /></>);
  expect(m.text()).toBe("reviewingchecking");
});
