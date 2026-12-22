import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { codecastPath } from "./codecastDir.js";
import { isolateCodecastDir } from "./test-helpers/codecastDir.js";
import {
  ABSENT_HOLD_MS,
  applyServerTombstones,
  forgetTombstoneCache,
  isDeletedTombstone,
  isTombstoned,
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
    expect(isTombstoned("plain-1")).toBe(false);
  });

  test("an expired id and a deleted id are both tombstoned, and only the deleted one says its files may go", () => {
    applyServerTombstones({ expired: [{ session_id: "exp-1", delete_at: 5 }], deleted: [{ session_id: "del-1", deleted_at: 3 }] });
    expect(isTombstoned("exp-1")).toBe(true);
    expect(isTombstoned("del-1")).toBe(true);
    expect(isDeletedTombstone("exp-1")).toBe(false);
    expect(isDeletedTombstone("del-1")).toBe(true);
  });

  test("every id the session held is tombstoned, the earlier ones too", () => {
    applyServerTombstones({
      expired: ["stub-a", "real-a", "later-a"].map((session_id) => ({ session_id, delete_at: 9 })),
      deleted: [],
    });
    for (const id of ["stub-a", "real-a", "later-a"]) expect(isTombstoned(id)).toBe(true);
  });

  test("the tombstone survives a daemon restart, with no refresh in between", () => {
    applyServerTombstones({ expired: [{ session_id: "exp-2" }], deleted: [{ session_id: "del-2" }] });
    forgetTombstoneCache();
    expect(JSON.parse(fs.readFileSync(codecastPath("temporary-tombstones.json"), "utf8")).expired["exp-2"]).toBeDefined();
    expect(isTombstoned("exp-2")).toBe(true);
    expect(isTombstoned("del-2")).toBe(true);
  });

  test("an unreadable file is an empty list, not a crash", () => {
    fs.writeFileSync(codecastPath("temporary-tombstones.json"), "{ not json");
    forgetTombstoneCache();
    expect(isTombstoned("anything")).toBe(false);
  });

  test("a session kept during its grace day syncs again, after the hold", () => {
    applyServerTombstones({ expired: [{ session_id: "kept-1" }], deleted: [] }, 1_000);
    applyServerTombstones({ expired: [], deleted: [] }, 2_000);
    expect(isTombstoned("kept-1")).toBe(true);
    applyServerTombstones({ expired: [], deleted: [] }, 2_000 + ABSENT_HOLD_MS);
    expect(isTombstoned("kept-1")).toBe(false);
  });

  test("an expired session the server lists again keeps its tombstone and restarts the hold", () => {
    applyServerTombstones({ expired: [{ session_id: "back-1" }], deleted: [] }, 1_000);
    applyServerTombstones({ expired: [], deleted: [] }, 2_000);
    applyServerTombstones({ expired: [{ session_id: "back-1" }], deleted: [] }, 3_000);
    applyServerTombstones({ expired: [], deleted: [] }, 3_000 + ABSENT_HOLD_MS - 1);
    expect(isTombstoned("back-1")).toBe(true);
  });

  test("a deleted tombstone is never dropped, and moving from expired to deleted keeps it tombstoned", () => {
    applyServerTombstones({ expired: [{ session_id: "move-1" }], deleted: [] }, 1_000);
    applyServerTombstones({ expired: [], deleted: [{ session_id: "move-1" }] }, 2_000);
    applyServerTombstones({ expired: [], deleted: [] }, 2_000 + 10 * ABSENT_HOLD_MS);
    expect(isTombstoned("move-1")).toBe(true);
    expect(isDeletedTombstone("move-1")).toBe(true);
  });

  test("handled deleted sessions are not offered again, and the mark survives a restart", () => {
    applyServerTombstones({ expired: [], deleted: [{ session_id: "h-1" }, { session_id: "h-2" }] });
    markHandled("h-1");
    forgetTombstoneCache();
    expect(unhandledDeleted()).toEqual(["h-2"]);
    applyServerTombstones({ expired: [], deleted: [{ session_id: "h-1" }, { session_id: "h-2" }] });
    expect(unhandledDeleted()).toEqual(["h-2"]);
  });
});
