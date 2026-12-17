import { describe, expect, test } from "bun:test";
import { BASE_RETRY_MS, MAX_RETRY_MS, MIN_RETRY_MS, pendingFields, retryDelay } from "./pushRetry";

describe("retryDelay", () => {
  test("what the provider asked for wins", () => {
    expect(retryDelay(30_000, 1)).toBe(30_000);
    expect(retryDelay(30_000, 3)).toBe(30_000);
  });

  test("an ask is kept within a second and two minutes", () => {
    expect(retryDelay(0, 1)).toBe(MIN_RETRY_MS);
    expect(retryDelay(10, 1)).toBe(MIN_RETRY_MS);
    expect(retryDelay(9_999_000, 1)).toBe(MAX_RETRY_MS);
    expect(MAX_RETRY_MS).toBe(120_000);
  });

  test("no ask is a default that doubles with each retry", () => {
    expect([1, 2, 3].map((retry) => retryDelay(undefined, retry))).toEqual([BASE_RETRY_MS, BASE_RETRY_MS * 2, BASE_RETRY_MS * 4]);
    expect(retryDelay(undefined, 10)).toBe(MAX_RETRY_MS);
    expect(retryDelay(Number.NaN, 1)).toBe(BASE_RETRY_MS);
  });
});

describe("pendingFields", () => {
  const ext = { field_ts: { title: 5_000, status: 1_000 } };

  test("a field a later push wrote is no longer pending", () => {
    expect(pendingFields(ext, ["title", "status", "priority"], 2_000)).toEqual(["status", "priority"]);
  });

  test("a field written at the same moment or before the failure is still pending", () => {
    expect(pendingFields(ext, ["title"], 5_000)).toEqual(["title"]);
  });

  test("a push that is not a retry keeps all its fields", () => {
    expect(pendingFields(ext, ["title", "status"], undefined)).toEqual(["title", "status"]);
  });
});
