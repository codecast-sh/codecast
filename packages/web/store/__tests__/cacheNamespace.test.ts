import { expect, test } from "bun:test";
import { cacheFileName, pickCacheStorage } from "../cacheNamespace";

class FakeStorage {
  constructor(readonly databaseName: string) {}
}
const kv = { default: { databaseName: "original" }, SQLiteStorage: FakeStorage };

test("the original namespace keeps the original cache and pending files", () => {
  const { storage, pending } = pickCacheStorage(kv, "");
  expect(storage).toBe(kv.default);
  expect((pending as FakeStorage).databaseName).toBe("codecast-pending-input");
});

test("each other server gets cache and pending files of its own", () => {
  const a = pickCacheStorage(kv, "serverone");
  const b = pickCacheStorage(kv, "servertwo");
  expect((a.storage as FakeStorage).databaseName).toBe("codecast-store-serverone");
  expect((a.pending as FakeStorage).databaseName).toBe("codecast-pending-input-serverone");
  expect((b.storage as FakeStorage).databaseName).toBe("codecast-store-servertwo");
  expect(a.storage).not.toBe(kv.default);
  expect(cacheFileName("codecast-store", "")).toBe("codecast-store");
});

test("a binary that cannot open a second file runs in memory, never on another server's file", () => {
  expect(pickCacheStorage({ default: kv.default }, "serverone")).toEqual({ storage: null, pending: null });
});
