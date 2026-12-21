import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { hashToken, verifyApiToken } from "./apiTokens";
import { getUserOrToken, requireUserOrToken } from "./lib/auth";
import { DEVICE_BOUND_TOKEN_PREFIX, presentToken } from "@platform/auth/convex";

// A refused token leaves one log line saying why and whose, and never the
// secret: prod once took ~10k refused calls an hour from one daemon with no
// way to tell which machine it was.

const USER = "u_owner" as any;
const BOUND = `${DEVICE_BOUND_TOKEN_PREFIX}bound-secret-value`;
const EXPIRED = "expired-secret-value";
const SETUP = "setup-secret-value";
const GOOD = "good-secret-value";

async function db() {
  return makeFakeDb({
    api_tokens: [
      { _id: "tok_bound", user_id: USER, token_hash: await hashToken(BOUND), name: "macOS - laptop", created_at: 1, last_used_at: 1, device_id: "device-aaa" },
      { _id: "tok_expired", user_id: USER, token_hash: await hashToken(EXPIRED), name: "old", created_at: 1, last_used_at: 1, expires_at: 2 },
      { _id: "tok_setup", user_id: USER, token_hash: await hashToken(SETUP), name: "setup-2026-12-07", created_at: 1, last_used_at: 1, expires_at: Date.now() + 60_000 },
      { _id: "tok_good", user_id: USER, token_hash: await hashToken(GOOD), name: "cli", created_at: 1, last_used_at: 1 },
    ],
  });
}

let warn: ReturnType<typeof spyOn>;
beforeEach(() => {
  warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

function recorded(): Record<string, unknown> {
  const lines = warn.mock.calls.map((c: unknown[]) => String(c[0])).filter((l: string) => l.startsWith("[auth] api token rejected"));
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0].slice("[auth] api token rejected ".length));
}

describe("a refused api token is recorded with its reason and owner", () => {
  test("unknown token: not_found, with the presented device and no owner", async () => {
    const ctx = { db: await db() } as any;
    expect(await verifyApiToken(ctx, presentToken("no-such-secret", "device-zzz"))).toBeNull();
    expect(recorded()).toMatchObject({ reason: "not_found", presented_device_id: "device-zzz", user_id: null, token_id: null });
  });

  test("expired token: expired, with its owner", async () => {
    const ctx = { db: await db() } as any;
    expect(await verifyApiToken(ctx, EXPIRED)).toBeNull();
    expect(recorded()).toMatchObject({ reason: "expired", user_id: USER, token_id: "tok_expired" });
  });

  test("setup token used as a bearer: setup", async () => {
    const ctx = { db: await db() } as any;
    expect(await verifyApiToken(ctx, SETUP)).toBeNull();
    expect(recorded()).toMatchObject({ reason: "setup", token_id: "tok_setup" });
  });

  test("bound token from another machine: device_mismatch, naming both devices", async () => {
    const ctx = { db: await db() } as any;
    expect(await verifyApiToken(ctx, presentToken(BOUND, "device-bbb"))).toBeNull();
    expect(recorded()).toMatchObject({
      reason: "device_mismatch",
      presented_device_id: "device-bbb",
      token_device_id: "device-aaa",
      user_id: USER,
      token_id: "tok_bound",
      token_name: "macOS - laptop",
    });
  });

  test("the line never carries the secret or its hash", async () => {
    const ctx = { db: await db() } as any;
    await verifyApiToken(ctx, presentToken(BOUND, "device-bbb"));
    const line = String(warn.mock.calls[0][0]);
    expect(line).not.toContain("bound-secret-value");
    expect(line).not.toContain(await hashToken(BOUND));
  });

  test("an accepted token records nothing", async () => {
    const ctx = { db: await db() } as any;
    expect(await verifyApiToken(ctx, GOOD)).toMatchObject({ userId: USER, tokenId: "tok_good" });
    expect(await verifyApiToken(ctx, presentToken(BOUND, "device-aaa"))).toMatchObject({ tokenId: "tok_bound" });
    expect(warn).not.toHaveBeenCalled();
  });
});

// browserTabs:report and ~40 other functions authenticate through the
// lib/auth helpers, which call the platform verifier directly.
describe("the requireUserOrToken / getUserOrToken path records a refusal too", () => {
  const anonymous = { getUserIdentity: async () => null };

  test("a refused token throws Unauthorized and leaves one line naming why", async () => {
    const ctx = { db: await db(), auth: anonymous } as any;
    await expect(requireUserOrToken(ctx, presentToken(BOUND, "device-bbb"))).rejects.toThrow("Unauthorized");
    expect(recorded()).toMatchObject({ reason: "device_mismatch", presented_device_id: "device-bbb", token_device_id: "device-aaa", user_id: USER });
  });

  test("an accepted token, or no token, records nothing", async () => {
    const ctx = { db: await db(), auth: anonymous } as any;
    expect(await getUserOrToken(ctx, GOOD)).toBe(USER);
    expect(await getUserOrToken(ctx, undefined)).toBeNull();
    expect(warn.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith("[auth] api token rejected"))).toHaveLength(0);
  });
});
