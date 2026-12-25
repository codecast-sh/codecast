// Whatever asks whether a recording runs anywhere in the app (a new reply being
// read aloud, for one) is told when that changes, so it need not poll.
import { afterEach, expect, test } from "bun:test";
import { _resetDictationForTests, createDictation, dictationRunning, subscribeDictationRunning } from "./dictation";

afterEach(() => _resetDictationForTests());

const field = { getValue: () => "", getSelection: () => null, setValue() {} };
const open = () => createDictation(field as any, { open: () => new Promise(() => {}) } as any, () => {});

test("a recording starting and ending is announced, once each", () => {
  const seen: boolean[] = [];
  const off = subscribeDictationRunning(() => void seen.push(dictationRunning()));
  const d = open();
  d.start();
  expect(seen).toEqual([true]);
  d.dispose();
  expect(seen).toEqual([true, false]);
  off();
});

test("a listener that left is not told again", () => {
  const seen: boolean[] = [];
  const off = subscribeDictationRunning(() => void seen.push(dictationRunning()));
  off();
  const d = open();
  d.start();
  d.dispose();
  expect(seen).toEqual([]);
});

test("a reset of the app's dictations is announced", () => {
  const d = open();
  d.start();
  const seen: boolean[] = [];
  subscribeDictationRunning(() => void seen.push(dictationRunning()));
  _resetDictationForTests();
  expect(seen).toEqual([false]);
});
