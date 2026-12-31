// Code changes in the store (docs/architecture/changes.md CH16): a person's edit, link, drop and share paint at once,
// hold over an answer from before the server had them, settle on the server's own words and go back when it refuses; one
// `get` answer lands as the record and its detail; a refused read takes both away; a list answer drops the open changes
// it no longer holds, and nothing it has no word on.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useInboxStore } from "../inboxStore";
import { COLLECTION_RETENTION } from "../cacheRetention";
import { UNDO_SPECS } from "../undo/policy";
import { makeAppDispatch } from "../../lib/hostedKick";
import { codeChangeInStore } from "../../lib/changes/inStore";
import { codeChangeLifecycle } from "../../lib/changes/record";
import { DETAIL_ROW_CAPS, pinDetailRows, resetDetailPins } from "../../lib/detailRows";
import { applyCodeChange, applyCodeChanges, dropCodeChangeCopies, recheckFinished, resetCodeChangeRechecks } from "../../hooks/useCodeChanges";
import { changesGone, finishedGone, OPEN_CHANGES_READ, RECENT_CHANGES_READ, type FinishedPage } from "../../lib/changes/listAnswer";
import { _resetSnapshotLedger, deleteAllowed } from "../idbCollectionDiff";
import { setFollowerTee } from "../syncReplication";
import { applyMutAsHost, recordingFollowerTee } from "./replicationTestKit";
import { CHANGE_NOW, changeAnswer, changeRow, checkingRun } from "../../test-helpers/codeChanges";

const WS = "team:t1";
const ID = changeRow(1)._id;
const TASK = "tsk7".padEnd(32, "0");
const owner = {};
const st = () => useInboxStore.getState() as any;
const tick = () => new Promise((r) => setTimeout(r, 0));
const row = () => st().codeChanges[ID];
const view = () => codeChangeInStore(st(), "chg-1")!;

let calls: Array<{ action: string; args: any; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
const answer = async (i: number, value: unknown = null) => {
  if (value instanceof Error) calls[i].reject(value); else calls[i].resolve(value);
  for (let n = 0; n < 5; n++) await tick();
};

beforeEach(() => {
  calls = [];
  resetDetailPins();
  useInboxStore.setState({
    currentUser: { _id: "u_me", name: "Me" }, pending: {}, codeChanges: {}, codeChangeDetails: {}, sessionDecisions: {}, syncRole: "host",
    tasks: { [TASK]: { _id: TASK, short_id: "ct-7", title: "Ship the board", status: "in_progress" } },
  } as any);
  st()._setDispatch(makeAppDispatch((a) => new Promise((resolve, reject) => { calls.push({ action: a.action, args: a.args, resolve, reject }); }), async () => {}), { owner });
  applyCodeChanges(WS, [changeRow(1)]);
});
afterEach(() => st()._clearDispatch(owner));

describe("a person's words", () => {
  test("paint at once, hold over an older answer, and settle on the server's", async () => {
    void st().updateCodeChange("CHG-1", { title: "  Say why a\n run stopped ", summary: "" });
    expect(row()).toMatchObject({ title: "Say why a run stopped", title_source: "person" });
    expect(row().summary).toBeUndefined();
    await tick();
    expect(calls[0]).toMatchObject({ action: "updateCodeChange" });
    // The list moved for another reason before the server had the edit.
    applyCodeChanges(WS, [changeRow(1, { head_sha: "abc1234", updated_at: CHANGE_NOW - 1 })]);
    expect(row()).toMatchObject({ title: "Say why a run stopped", title_source: "person", head_sha: "abc1234" });
    // The server stamps its own time; its answer is the last word.
    await answer(0);
    applyCodeChanges(WS, [changeRow(1, { title: "Say why a run stopped", title_source: "person", updated_at: CHANGE_NOW + 5 })]);
    expect(row()).toMatchObject({ title: "Say why a run stopped", updated_at: CHANGE_NOW + 5 });
    applyCodeChanges(WS, [changeRow(1, { title: "A teammate's words", title_source: "person", updated_at: CHANGE_NOW + 9 })]);
    expect(row().title).toBe("A teammate's words");
  });

  test("go back when the server refuses them", async () => {
    const said = st().updateCodeChange("chg-1", { title: "Not mine to say" }).catch((e: Error) => e.message);
    await tick();
    expect(row().title).toBe("Not mine to say");
    await answer(0, new Error("Uncaught Error: Change not found"));
    expect(await said).toContain("Change not found");
    expect(row()).toMatchObject({ title: "Change 1", title_source: "files" });
  });

  test("a summary taken away is gone at once, in the person's name, and an older answer does not bring it back", async () => {
    applyCodeChanges(WS, [changeRow(1, { summary: "From the files", summary_source: "files", updated_at: CHANGE_NOW })]);
    void st().updateCodeChange("chg-1", { summary: "" });
    expect([row().summary, row().summary_source]).toEqual([undefined, "person"]);
    await tick();
    applyCodeChanges(WS, [changeRow(1, { summary: "From the files", summary_source: "files", head_sha: "abc1234", updated_at: CHANGE_NOW })]);
    expect([row().summary, row().head_sha]).toEqual([undefined, "abc1234"]);
  });

  test("an empty title writes nothing", () => {
    const before = row();
    void st().updateCodeChange("chg-1", { title: "  " });
    expect(row()).toBe(before);
  });
});

describe("its task", () => {
  test("a link shows the task's own row, and an unlink holds until the server drops it", async () => {
    applyCodeChange(changeAnswer(1));
    void st().linkCodeChangeTask("chg-1", "ct-7");
    expect(row().task_id).toBe(TASK);
    expect(view().task).toEqual({ _id: TASK, short_id: "ct-7", title: "Ship the board", status: "in_progress" });
    await tick();
    const linked = changeAnswer(1, { task_id: TASK, updated_at: CHANGE_NOW, task: { _id: TASK, short_id: "ct-7", title: "Ship the board", status: "in_progress" } });
    await answer(0);
    applyCodeChange(linked);

    void st().linkCodeChangeTask("chg-1", null);
    expect(view().task).toBeNull();
    await tick();
    applyCodeChange({ ...linked, updated_at: CHANGE_NOW + 1 });
    expect(view().task).toBeNull();
    await answer(1);
    applyCodeChange(changeAnswer(1, { updated_at: CHANGE_NOW + 2 }));
    expect(row().task_id).toBeUndefined();
    // Someone else links it again.
    applyCodeChange({ ...linked, updated_at: CHANGE_NOW + 3 });
    expect(view().task).toMatchObject({ short_id: "ct-7" });
  });

  test("one this window does not hold is the server's to resolve", () => {
    const before = row();
    void st().linkCodeChangeTask("chg-1", "ct-9999");
    expect(row()).toBe(before);
  });

  test("one the reader may not see says so and no more", () => {
    applyCodeChange(changeAnswer(1, { task_id: "tsk9".padEnd(32, "0"), task: { private: true } }));
    expect(view().task).toEqual({ private: true });
  });
});

test("undo sends back the prior words and task, and offers none for a first summary", () => {
  const ctx = (field: string, before: unknown, after: unknown) => ({
    args: [ID], before: { codeChanges: { [ID]: changeRow(1) } }, changes: [{ store: "codeChanges", id: ID, field, before, after }, { store: "codeChanges", id: ID, field: "updated_at", before: 1, after: 2 }],
  }) as any;
  const sent = (action: string, c: any) => [UNDO_SPECS[action]!.label(c), (UNDO_SPECS[action]!.inverse as any)(c).map((i: any) => [i.action, i.args])];
  expect(sent("updateCodeChange", ctx("title", "Change 1", "New"))).toEqual(["Edited “Change 1”", [["updateCodeChange", [ID, { title: "Change 1" }]]]]);
  expect(UNDO_SPECS.updateCodeChange!.label(ctx("summary", undefined, "First"))).toBeNull();
  expect(sent("linkCodeChangeTask", ctx("task_id", undefined, TASK))).toEqual(["Linked the task of “Change 1”", [["linkCodeChangeTask", [ID, null]]]]);
  expect(sent("linkCodeChangeTask", ctx("task_id", TASK, undefined))).toEqual(["Unlinked the task of “Change 1”", [["linkCodeChangeTask", [ID, TASK]]]]);
});

describe("a drop", () => {
  test("closes it at once, in the person's name, and names the pull request to close", async () => {
    applyCodeChange(changeAnswer(1));
    const dropped = st().dropCodeChange("chg-1", " Not needed ");
    expect(row()).toMatchObject({ closed_at: expect.any(Number), closed_by: "u_me", closed_note: "Not needed" });
    expect(codeChangeLifecycle(view())!.now.state).toBe("stopped");
    await tick();
    // An answer from before the drop does not open it again.
    applyCodeChange(changeAnswer(1, { updated_at: CHANGE_NOW }));
    expect(row().closed_at).toBeGreaterThan(0);
    await answer(0, { short_id: "chg-1", dropped: true, pull_request: { repository: "acme/app", number: 4 } });
    expect(await dropped).toEqual({ short_id: "chg-1", dropped: true, pull_request: { repository: "acme/app", number: 4 } });
  });

  test("one that has landed is not painted dropped, and a refusal opens it again", async () => {
    applyCodeChanges(WS, [changeRow(1, { landed_at: CHANGE_NOW })]);
    void st().dropCodeChange("chg-1").catch(() => {});
    expect(row().closed_at).toBeUndefined();
    await tick();
    applyCodeChanges(WS, [changeRow(1, { updated_at: CHANGE_NOW + 1 })]);
    void st().dropCodeChange("chg-1").catch(() => {});
    expect(row().closed_at).toBeGreaterThan(0);
    await tick();
    await answer(1, new Error("Uncaught Error: That run belongs to somebody else"));
    expect(row().closed_at).toBeUndefined();
  });
});

test("its link goes on and off at once, on the detail, which alone carries it", async () => {
  applyCodeChange(changeAnswer(1));
  void st().shareCodeChange("chg-1", "tok1");
  expect([view().share_token, row().share_token]).toEqual(["tok1", undefined]);
  await tick();
  await answer(0);
  applyCodeChange(changeAnswer(1, { share_token: "tok1" }));
  void st().shareCodeChange("chg-1", null);
  expect(view().share_token).toBeUndefined();
  await tick();
  await answer(1);
  applyCodeChange(changeAnswer(1));
  applyCodeChange(changeAnswer(1, { share_token: "tok2" }));
  expect(view().share_token).toBe("tok2");
});

test("its link says at once which words it was confirmed with, on the detail alone", async () => {
  applyCodeChange(changeAnswer(1, { title: "Named by a person", title_source: "person", share_token: "tok1", shared_words: { title: "A code change", summary: null } }));
  expect([view().shared_words, row().shared_words]).toEqual([{ title: "A code change", summary: null }, undefined]);
  void st().shareCodeChange("chg-1", "tok1");
  expect(view().shared_words).toEqual({ title: "Named by a person", summary: null });
  void st().shareCodeChange("chg-1", null);
  expect(view().shared_words).toBeUndefined();
});

describe("one change's read", () => {
  test("the record has one home, and a run that only moved still lands", () => {
    applyCodeChange(changeAnswer(1, { title: "Say why", runs: [checkingRun("r1")] }));
    expect(st().codeChangeDetails[ID].title).toBeUndefined();
    expect(row().runs).toBeUndefined();
    expect(view()).toMatchObject({ title: "Say why", owner: "Dana" });
    const checking = codeChangeLifecycle(view(), { id: "u_me" })!;
    expect(checking.now.stage).toBe("check");
    applyCodeChange(changeAnswer(1, { title: "Say why", runs: [checkingRun("r1", { status: "failed", fail_reason: "CI failed" })] }));
    expect(codeChangeLifecycle(view(), { id: "u_me" })!.now.word).not.toBe(checking.now.word);
  });

  test("the same view while nothing of it moved", () => {
    applyCodeChange(changeAnswer(1, { runs: [checkingRun("r1")] }));
    const first = view();
    applyCodeChange(changeAnswer(1, { runs: [checkingRun("r1")] }));
    st().syncTable("tasks", [{ _id: TASK, short_id: "ct-7", title: "Moved", status: "done" }]);
    expect(view()).toBe(first);
  });

  test("a record alone says nothing of a change that is under way", () => {
    expect(codeChangeLifecycle(view())).toBeNull();
    applyCodeChanges(WS, [changeRow(1, { landed_at: CHANGE_NOW, landed_sha: "abc1234" })]);
    expect(codeChangeLifecycle(view())).not.toBeNull();
  });

  test("a card this viewer answered waits on nobody", () => {
    const card = { _id: "dec1".padEnd(32, "0"), short_id: "sd-1", question: "Ship it?", status: "pending", options: [], asked_user_ids: ["u_me"], created_at: 1 };
    applyCodeChange(changeAnswer(1, { decision: card, runs: [checkingRun("r1", { status: "paused", gate_decision_id: card._id, gate_decision_status: "pending" })] }));
    expect(view().decision).toMatchObject({ short_id: "sd-1" });
    useInboxStore.setState({ sessionDecisions: { [card._id]: { ...card, status: "answered" } } } as any);
    expect(view().decision).toBeNull();
    expect((view().runs![0] as any).gate_decision_status).toBe("answered");
  });

  test("refused, both copies leave, and its next answer brings it back", () => {
    applyCodeChange(changeAnswer(1));
    dropCodeChangeCopies("chg-1");
    expect([row(), st().codeChangeDetails[ID]]).toEqual([undefined, undefined]);
    applyCodeChange(changeAnswer(1));
    expect(view().owner).toBe("Dana");
  });

  test("the window holds no more than its cap, and never lets go of one on screen", () => {
    applyCodeChange(changeAnswer(1));
    const release = pinDetailRows("codeChangeDetails", [ID]);
    for (let n = 2; n <= DETAIL_ROW_CAPS.codeChangeDetails + 5; n++) applyCodeChange(changeAnswer(n));
    expect(Object.keys(st().codeChangeDetails)).toHaveLength(DETAIL_ROW_CAPS.codeChangeDetails);
    expect(st().codeChangeDetails[ID]).toBeDefined();
    release();
  });
});

/** An answer of a workspace with more changes than one answer holds: a hundred others beside these. */
const busy = (...rows: any[]) => [...rows, ...Array.from({ length: RECENT_CHANGES_READ }, (_, i) => changeRow(900 + i))];
const heldNames = () => Object.values(st().codeChanges).map((c: any) => c.short_id).filter((id) => Number(id.slice(4)) < 900).sort();

describe("a list answer", () => {
  test("drops an open change it no longer holds, and leaves what it has no word on", () => {
    const pinned = changeRow(6);
    applyCodeChanges(WS, busy(changeRow(1), changeRow(2), changeRow(3, { landed_at: 5, updated_at: CHANGE_NOW - 40 * 60_000 }), pinned));
    st().syncTable("codeChanges", [changeRow(4, { workspace: "team:t2" }), changeRow(5, { started_at: undefined })]);
    const release = pinDetailRows("codeChangeDetails", [pinned._id]);
    applyCodeChanges(WS, busy(changeRow(1)));
    release();
    expect(heldNames()).toEqual(["chg-1", "chg-3", "chg-4", "chg-5", "chg-6"]);
    // Dropped, never buried: it is back with the next answer that has it.
    applyCodeChanges(WS, [changeRow(1), changeRow(2)]);
    expect(st().codeChanges[changeRow(2)._id]).toBeDefined();
  });

  test("a full one says nothing of a change older than its oldest open one", () => {
    const full = Array.from({ length: OPEN_CHANGES_READ }, (_, i) => changeRow(1000 + i));
    const held = { old: changeRow(1), gone: changeRow(5000) };
    expect(changesGone(held as any, full, WS)).toEqual([held.gone._id]);
    expect(changesGone(held as any, full.slice(1), WS)).toEqual([held.old._id, held.gone._id]);
    // An older one beside them moved lately, and says nothing of those between.
    expect(changesGone(held as any, [...full, changeRow(0)], WS)).toEqual([held.gone._id]);
  });

  test("takes away an ended one that left the workspace, as far back as the ended ones it carries", () => {
    const at = (n: number, minutes: number) => changeRow(n, { landed_at: 5, updated_at: CHANGE_NOW - minutes * 60_000 });
    applyCodeChanges(WS, busy(changeRow(1), at(5, 10), at(6, 20), at(7, 90)));
    applyCodeChanges(WS, busy(changeRow(1), at(6, 20)));
    expect(heldNames()).toEqual(["chg-1", "chg-6", "chg-7"]);
    // One shorter than an answer can be is the whole workspace, so what it left out is gone however long ago it moved.
    applyCodeChanges(WS, [changeRow(1), at(6, 20)]);
    expect(heldNames()).toEqual(["chg-1", "chg-6"]);
    // Nothing at all is there for a reader who left the workspace.
    applyCodeChanges(WS, []);
    expect(st().codeChanges).toEqual({});
  });
});

describe("the ended changes older than an answer", () => {
  const DAY = 24 * 60 * 60_000;
  const landed = (n: number, days: number) => changeRow(n, { landed_at: CHANGE_NOW - days * DAY, updated_at: CHANGE_NOW - days * DAY });
  const closed = (n: number, days: number) => changeRow(n, { closed_at: CHANGE_NOW - days * DAY, updated_at: CHANGE_NOW - days * DAY });
  const page = (rows: any[], isDone = false): FinishedPage => ({ page: rows, isDone, continueCursor: `after ${rows.length}` });

  test("are read for once, and one no finished page holds leaves", async () => {
    resetCodeChangeRechecks();
    const answer = busy(changeRow(1), landed(2, 1));
    applyCodeChanges(WS, answer);
    st().syncTable("codeChanges", [landed(3, 5), landed(4, 6), closed(5, 7), changeRow(6, { landed_at: 1, workspace: "team:t2" })]);
    const asked: string[] = [];
    const read = async (how: "shipped" | "closed", cursor: string | null) => {
      asked.push(`${how} ${cursor}`);
      return how === "closed" ? page([closed(5, 7)], true) : cursor ? page([landed(4, 6)]) : page([landed(2, 1)]);
    };
    await recheckFinished(WS, answer, read);
    expect(heldNames()).toEqual(["chg-1", "chg-2", "chg-4", "chg-5", "chg-6"]);
    expect(asked).toEqual(["shipped null", "shipped after 1", "closed null"]);
    await recheckFinished(WS, answer, read);
    expect(asked).toHaveLength(3);
  });

  test("stay when a page does not come, and say nothing past the last page read", async () => {
    resetCodeChangeRechecks();
    st().syncTable("codeChanges", [landed(3, 5)]);
    await recheckFinished(WS, busy(changeRow(1), landed(2, 1)), async () => { throw new Error("Could not find public function"); });
    expect(st().codeChanges[changeRow(3)._id]).toBeDefined();
    expect(await finishedGone([landed(3, 5)], async () => page([landed(2, 1)]))).toEqual([]);
  });
});

test("a refusal in a follower window reaches the host's copy, in memory and on disk", () => {
  _resetSnapshotLedger();
  const posted: any[] = [];
  applyCodeChanges(WS, [changeRow(1, { landed_at: 5 }), changeRow(2)]);
  const shared = st().codeChanges;
  useInboxStore.setState({ syncRole: "follower" } as any);
  setFollowerTee(st(), recordingFollowerTee(posted));
  dropCodeChangeCopies("chg-1");
  setFollowerTee(st(), null);
  expect(row()).toBeUndefined();
  expect(deleteAllowed("codeChanges", ID, {})).toBe(false);

  // The host, whose store still holds it.
  useInboxStore.setState({ syncRole: "host", codeChanges: shared } as any);
  for (const m of posted) applyMutAsHost(m.updates);
  expect(Object.values(st().codeChanges).map((c: any) => c.short_id)).toEqual(["chg-2"]);
  expect(deleteAllowed("codeChanges", ID, {})).toBe(true);
});

test("the cache keeps every open change and a month of the rest", () => {
  const DAY = 24 * 60 * 60_000;
  const rows = [changeRow(1, { updated_at: CHANGE_NOW - 400 * DAY }), changeRow(2, { landed_at: 1, updated_at: CHANGE_NOW - 40 * DAY }), changeRow(3, { closed_at: 1, updated_at: CHANGE_NOW - DAY })];
  expect(COLLECTION_RETENTION.codeChanges!(rows, CHANGE_NOW).keep.map((c) => c.short_id).sort()).toEqual(["chg-1", "chg-3"]);
});
