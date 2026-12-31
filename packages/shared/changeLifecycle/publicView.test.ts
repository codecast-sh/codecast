// The words a stranger reads of a lifecycle (docs/architecture/changes.md CH14): nobody is named, and every stage a bar
// alone cannot explain says what it is.
import { expect, test } from "bun:test";
import { CHANGE_RUN_STATES, changeLifecycle, type ChangeFacts } from "./lifecycle";
import { publicNote, publicWord } from "./publicView";

const BASE: ChangeFacts = { vehicle: { kind: "branch", name: "b" }, reach_read: "none" };

test("no run state's word names the person or the role it waits on", () => {
  for (const state of CHANGE_RUN_STATES) for (const landed of [false, true]) {
    const { now } = changeLifecycle({ ...BASE, run: { state, stage: "check", live: true, who: "Quill" }, ...(landed ? { land: { state: "landed" as const } } : {}) });
    expect(publicWord(now.word)).not.toMatch(/quill|@/i);
  }
  expect(["asks Quill", "Quill's call", "with @quill", "stopped by Quill", "landing"].map(publicWord)).toEqual(["asks a person", "waits for approval", "with a person", "stopped", "landing"]);
});

test("a skipped or an unknown stage says what it is, and no other does", () => {
  const notes = (f: Partial<ChangeFacts>) => { const facts = { ...BASE, ...f }; return changeLifecycle(facts).stages.map((s) => publicNote(s, facts)); };
  expect(notes({ land: { state: "landed" }, reach_read: "read" })).toEqual([null, null, null, "Not on its path", "Not on its path"]);
  expect(notes({ land: { state: "landed" }, unread: { check: "none" }, reach_read: "unreadable" })).toEqual([null, "Not recorded", null, "Not public", null]);
  expect(notes({ unread: { check: "unreadable" } })).toEqual([null, "Not public", null, null, null]);
  expect(notes({ land: { state: "unknown" } })).toEqual([null, null, "Not recorded", null, null]);
});
