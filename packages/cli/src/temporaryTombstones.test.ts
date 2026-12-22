import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import {
  applyServerTombstones,
  deletedEntry,
  forgetTombstoneCache,
  isDeletedTombstone,
  markBusy,
  markHandled,
  unhandledDeleted,
} from "./temporaryTombstones.js";

const isolated = isolateCodecastDir("temporary-tombstones-");
afterAll(() => isolated.restore());
beforeEach(() => {
  fs.rmSync(codecastPath("temporary-tombstones.json"), { force: true });
  forgetTombstoneCache();
});

describe("temporary tombstones", () => {
  test("a session nobody listed is not tombstoned, with no file on disk either", () => {
    expect(isDeletedTombstone("plain-1")).toBe(false);
  });

  test("every id the session held is tombstoned, the earlier ones too", () => {
    applyServerTombstones({ deleted: ["stub-a", "real-a", "later-a"].map((session_id) => ({ session_id, deleted_at: 9 })) });
    for (const id of ["stub-a", "real-a", "later-a"]) expect(isDeletedTombstone(id)).toBe(true);
  });

  test("the agent and the expiry time the server named are kept with the entry", () => {
    applyServerTombstones({ deleted: [{ session_id: "del-1", deleted_at: 3, agent_type: "gemini", expired_at: 2 }] });
    expect(deletedEntry("del-1")).toMatchObject({ deleted_at: 3, agent_type: "gemini", expired_at: 2 });
  });

  test("the tombstone survives a daemon restart, with no refresh in between", () => {
    applyServerTombstones({ deleted: [{ session_id: "del-2" }] });
    forgetTombstoneCache();
    expect(JSON.parse(fs.readFileSync(codecastPath("temporary-tombstones.json"), "utf8")).deleted["del-2"]).toBeDefined();
    expect(isDeletedTombstone("del-2")).toBe(true);
  });

  test("an unreadable file is an empty list, not a crash", () => {
    fs.writeFileSync(codecastPath("temporary-tombstones.json"), "{ not json");
    forgetTombstoneCache();
    expect(isDeletedTombstone("anything")).toBe(false);
  });

  test("a file an older daemon wrote, with an expired list, gates nothing and loses the list on the next save", () => {
    fs.writeFileSync(codecastPath("temporary-tombstones.json"), JSON.stringify({ version: 1, expired: { "old-exp": { delete_at: 1 } }, deleted: { "old-del": {} } }));
    forgetTombstoneCache();
    expect(isDeletedTombstone("old-exp")).toBe(false);
    expect(isDeletedTombstone("old-del")).toBe(true);
    applyServerTombstones({ deleted: [{ session_id: "old-del" }] });
    expect(JSON.parse(fs.readFileSync(codecastPath("temporary-tombstones.json"), "utf8")).expired).toBeUndefined();
  });

  test("handled deleted sessions are not offered again, and the mark survives a restart", () => {
    applyServerTombstones({ deleted: [{ session_id: "h-1" }, { session_id: "h-2" }] });
    markHandled("h-1");
    forgetTombstoneCache();
    expect(unhandledDeleted()).toEqual(["h-2"]);
    applyServerTombstones({ deleted: [{ session_id: "h-1" }, { session_id: "h-2" }] });
    expect(unhandledDeleted()).toEqual(["h-2"]);
  });

  test("a handled entry the server no longer lists is dropped, an unhandled one stays", () => {
    applyServerTombstones({ deleted: [{ session_id: "gone-1" }, { session_id: "gone-2" }, { session_id: "kept-1" }] });
    markHandled("gone-1");
    applyServerTombstones({ deleted: [{ session_id: "kept-1" }] });
    expect(deletedEntry("gone-1")).toBeUndefined();
    expect(deletedEntry("gone-2")).toBeDefined();
    expect(isDeletedTombstone("kept-1")).toBe(true);
  });

  test("an id an agent held goes behind the ones not yet tried", () => {
    applyServerTombstones({ deleted: ["a", "b", "c"].map((session_id) => ({ session_id })) });
    markBusy("a", 100);
    markBusy("b", 50);
    expect(unhandledDeleted()).toEqual(["c", "b", "a"]);
  });
});
