// The synced count of an OpenCode session says how many messages of its list went out. These tests cover what the
// daemon does when the list under that count changes (the 2.x import drops messages, a session is read from the other
// table set), without a store: the list is a list of uuids.
import { describe, expect, test } from "bun:test";
import { opencodeCountCovers, opencodeCountFor } from "./opencodeStorage.js";

const list = (...uuids: string[]) => uuids.map((uuid) => ({ uuid }));
let n = 0;
const key = () => `store\0ses_${++n}`;

describe("opencodeCountFor", () => {
  test("a count whose newest message is still where it was stands, so a normal session resends nothing more", () => {
    const k = key();
    const synced = list("a", "b", "c");
    opencodeCountCovers(k, synced, 3);
    expect(opencodeCountFor(k, list("a", "b", "c", "d"), 3)).toBe(3);
  });

  test("a message dropped before the newest one moves the count with it", () => {
    const k = key();
    opencodeCountCovers(k, list("a", "n1", "b", "n2", "c"), 5);
    expect(opencodeCountFor(k, list("a", "b", "c", "d", "e"), 5)).toBe(3);
  });

  test("the newest synced message is gone: continue after the newest one the list still holds", () => {
    const k = key();
    opencodeCountCovers(k, list("a", "b", "c", "n1"), 4);
    // the import dropped the synthetic message the count ended on
    expect(opencodeCountFor(k, list("a", "b", "c", "d"), 4)).toBe(3);
  });

  test("several newest messages gone: step back over all of them", () => {
    const k = key();
    opencodeCountCovers(k, list("a", "b", "n1", "n2", "n3"), 5);
    expect(opencodeCountFor(k, list("a", "b", "d"), 5)).toBe(2);
  });

  test("none of the covered messages is in the list: start over, as before", () => {
    const k = key();
    opencodeCountCovers(k, list("a", "b", "c"), 3);
    expect(opencodeCountFor(k, list("x", "y", "z"), 3)).toBe(0);
  });

  test("a count nothing is known about stands: a session read before a restart has no record, and no count either", () => {
    expect(opencodeCountFor(key(), list("a", "b"), 2)).toBe(2);
    expect(opencodeCountFor(key(), list("a", "b"), 0)).toBe(0);
  });

  test("a fork's baseline, one past its copied history, keeps that distance after the list changes", () => {
    const k = key();
    const copy = list("f1", "f2", "n1", "f3");
    // seeded: the copy is in convex already, and the boundary message is not sent again
    expect(opencodeCountCovers(k, copy, copy.length + 1)).toBe(5);
    expect(opencodeCountFor(k, list("f1", "f2", "f3", "f4"), 5)).toBe(4);
  });

  test("a list that got shorter (an undo) is found again at its new place", () => {
    const k = key();
    opencodeCountCovers(k, list("a", "b", "c", "d"), 4);
    expect(opencodeCountFor(k, list("a", "b"), 4)).toBe(2);
  });

  test("a fork never starts below its copied history, however many messages came after it", () => {
    const k = key();
    const copy = list("f1", "f2", "f3");
    expect(opencodeCountCovers(k, copy, 4)).toBe(4);
    const grown = Array.from({ length: 60 }, (_, i) => `m${i}`);
    // the daemon sent 60 more, so the copy is no longer among the newest 32 it remembers
    opencodeCountCovers(k, list(...copy.map((m) => m.uuid), ...grown), 63);
    // none of those 32 is left (an undo) and the copy is: continue after it
    expect(opencodeCountFor(k, list("f1", "f2", "f3", "x"), 63)).toBe(4);
  });

  test("a fork's floor holds when the remembered messages moved too, and the floor message itself may sit anywhere", () => {
    const k = key();
    opencodeCountCovers(k, list("f1", "f2", "f3"), 4);
    opencodeCountCovers(k, list("f1", "f2", "f3", "a", "b"), 5);
    // the copy shifted down by two new messages before it: the count moves with the remembered message
    expect(opencodeCountFor(k, list("n", "m", "f1", "f2", "f3", "b", "c"), 5)).toBe(6);
    // only the copy is left of what was remembered, and the count does not drop below the message after it
    expect(opencodeCountFor(k, list("f1", "f2", "f3", "z"), 5)).toBe(4);
  });

  test("a fork whose copy is gone from the list too starts over like any session", () => {
    const k = key();
    opencodeCountCovers(k, list("f1", "f2"), 3);
    expect(opencodeCountFor(k, list("x", "y"), 3)).toBe(0);
  });

  test("only the newest messages are remembered, and a session that moved past all of them starts over", () => {
    const k = key();
    const long = Array.from({ length: 100 }, (_, i) => `m${i}`);
    opencodeCountCovers(k, list(...long), 100);
    expect(opencodeCountFor(k, list(...long.slice(0, 60), "x"), 100)).toBe(0);
    const j = key();
    opencodeCountCovers(j, list(...long), 100);
    expect(opencodeCountFor(j, list(...long.slice(0, 75), "x"), 100)).toBe(75);
  });
});
