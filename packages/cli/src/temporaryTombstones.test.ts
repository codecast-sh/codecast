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
  markNotFound,
  NOT_FOUND_TRIES,
  BUSY_RETRY_MS,
  BUSY_SLOW_AFTER,
  BUSY_SLOW_RETRY_MS,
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

  test("an entry a complete read no longer lists is dropped, handled or not, and the session syncs again", () => {
    applyServerTombstones({ deleted: [{ session_id: "gone-1" }, { session_id: "gone-2" }, { session_id: "kept-1" }] });
    markHandled("gone-1");
    markBusy("gone-2", 5);
    applyServerTombstones({ deleted: [{ session_id: "kept-1" }] });
    expect(deletedEntry("gone-1")).toBeUndefined();
    expect(deletedEntry("gone-2")).toBeUndefined();
    expect(isDeletedTombstone("gone-1") || isDeletedTombstone("gone-2")).toBe(false); // the transcript gate lets them through
    expect(isDeletedTombstone("kept-1")).toBe(true);
    expect(unhandledDeleted()).toEqual(["kept-1"]);
    // Dropped on disk too: a restart does not bring them back.
    forgetTombstoneCache();
    expect(isDeletedTombstone("gone-1") || isDeletedTombstone("gone-2")).toBe(false);
  });

  test("an empty complete list drops everything", () => {
    applyServerTombstones({ deleted: [{ session_id: "a" }, { session_id: "b" }] });
    applyServerTombstones({ deleted: [] });
    expect(unhandledDeleted()).toEqual([]);
    expect(isDeletedTombstone("a") || isDeletedTombstone("b")).toBe(false);
  });

  test("an id an agent held goes behind the ones not yet tried", () => {
    applyServerTombstones({ deleted: ["a", "b", "c"].map((session_id) => ({ session_id })) });
    markBusy("a", 100);
    markBusy("b", 50);
    expect(unhandledDeleted()).toEqual(["c", "b", "a"]);
  });

  test("the file is written again only when the list changed it", () => {
    const list = { deleted: [{ session_id: "del-4", deleted_at: 3 }] };
    applyServerTombstones(list);
    const file = codecastPath("temporary-tombstones.json");
    const old = new Date(Date.now() - 3_600_000);
    fs.utimesSync(file, old, old);
    applyServerTombstones(list); // the same list again
    expect(fs.statSync(file).mtimeMs).toBe(old.getTime());
    applyServerTombstones({ deleted: [{ session_id: "del-4", deleted_at: 3 }, { session_id: "del-5" }] });
    expect(fs.statSync(file).mtimeMs).toBeGreaterThan(old.getTime());
    expect(deletedEntry("del-5")).toBeDefined();
  });

  test("an id an agent held is not due again for 30 minutes, the others are", () => {
    applyServerTombstones({ deleted: [{ session_id: "busy-1" }, { session_id: "free-1" }] });
    markBusy("busy-1", 1_000_000);
    expect(unhandledDeleted(1_000_000 + BUSY_RETRY_MS - 1)).toEqual(["free-1"]);
    expect(unhandledDeleted(1_000_000 + BUSY_RETRY_MS)).toEqual(["free-1", "busy-1"]);
  });

  test("a session busy again and again is retried more slowly, and still retried: the case is never lost", () => {
    applyServerTombstones({ deleted: [{ session_id: "stuck-1" }] });
    let at = 1_000_000;
    for (let tries = 1; tries < BUSY_SLOW_AFTER; tries++) {
      markBusy("stuck-1", at);
      expect(unhandledDeleted(at + BUSY_RETRY_MS)).toEqual(["stuck-1"]);
      at += BUSY_RETRY_MS;
    }
    markBusy("stuck-1", at); // the BUSY_SLOW_AFTER-th time in a row
    expect(deletedEntry("stuck-1")?.busy_tries).toBe(BUSY_SLOW_AFTER);
    expect(unhandledDeleted(at + BUSY_RETRY_MS)).toEqual([]);
    expect(unhandledDeleted(at + BUSY_SLOW_RETRY_MS - 1)).toEqual([]);
    expect(unhandledDeleted(at + BUSY_SLOW_RETRY_MS)).toEqual(["stuck-1"]);
  });

  test("the count of busy tries survives a refresh of the list and a restart", () => {
    applyServerTombstones({ deleted: [{ session_id: "stuck-2" }] });
    markBusy("stuck-2", 5);
    markBusy("stuck-2", 6);
    applyServerTombstones({ deleted: [{ session_id: "stuck-2", deleted_at: 9 }] });
    forgetTombstoneCache();
    expect(deletedEntry("stuck-2")?.busy_tries).toBe(2);
  });

  test("a file that was not found is looked for again a few times at the slow rate, and only then is the session handled", () => {
    applyServerTombstones({ deleted: [{ session_id: "nofile-1" }] });
    let at = 1_000_000;
    for (let tries = 1; tries < NOT_FOUND_TRIES; tries++) {
      markNotFound("nofile-1", at);
      expect(deletedEntry("nofile-1")?.handled_at).toBeUndefined();
      expect(unhandledDeleted(at + BUSY_SLOW_RETRY_MS - 1)).toEqual([]);
      expect(unhandledDeleted(at + BUSY_SLOW_RETRY_MS)).toEqual(["nofile-1"]);
      at += BUSY_SLOW_RETRY_MS;
    }
    markNotFound("nofile-1", at);
    expect(deletedEntry("nofile-1")?.handled_at).toBe(at);
    expect(unhandledDeleted(at + 10 * BUSY_SLOW_RETRY_MS)).toEqual([]);
  });

  test("a reused id the server lists with later times is not yet handled: the earlier decision is forgotten", () => {
    applyServerTombstones({ deleted: [{ session_id: "again-1", deleted_at: 100, expired_at: 90 }, { session_id: "same-1", deleted_at: 100 }] });
    markHandled("again-1", 500);
    markBusy("same-1", 500);
    markHandled("same-1", 501);
    // The same times again: nothing changes. A later delete of the same id: the decision made on the first one does not carry over.
    applyServerTombstones({ deleted: [{ session_id: "again-1", deleted_at: 100, expired_at: 90 }, { session_id: "same-1", deleted_at: 100 }] });
    expect(deletedEntry("again-1")?.handled_at).toBe(500);
    applyServerTombstones({ deleted: [{ session_id: "again-1", deleted_at: 200, expired_at: 190 }, { session_id: "same-1", deleted_at: 100 }] });
    expect(deletedEntry("again-1")).toMatchObject({ deleted_at: 200, expired_at: 190 });
    expect(deletedEntry("again-1")?.handled_at).toBeUndefined();
    expect(unhandledDeleted(1_000_000)).toContain("again-1");
    expect(deletedEntry("same-1")?.handled_at).toBe(501);
  });

  test("the conversation the server purged is kept with the entry, and a later purge of the id under another conversation starts the decision over", () => {
    applyServerTombstones({ deleted: [{ session_id: "conv-1", conversation_id: "c-1", deleted_at: 100 }] });
    expect(deletedEntry("conv-1")?.conversation_id).toBe("c-1");
    markHandled("conv-1", 500);
    applyServerTombstones({ deleted: [{ session_id: "conv-1", conversation_id: "c-1", deleted_at: 100 }] });
    expect(deletedEntry("conv-1")?.handled_at).toBe(500);
    // Same delete time, another conversation: it is another purge, so the files are looked at again, against the other conversation.
    applyServerTombstones({ deleted: [{ session_id: "conv-1", conversation_id: "c-2", deleted_at: 100 }] });
    expect(deletedEntry("conv-1")).toMatchObject({ conversation_id: "c-2" });
    expect(deletedEntry("conv-1")?.handled_at).toBeUndefined();
    forgetTombstoneCache();
    expect(deletedEntry("conv-1")?.conversation_id).toBe("c-2");
  });
});
