import { describe, expect, test } from "bun:test";
import { claudeFromPool, type Member } from "./team";

// A join's Claude step: start on a pooled account when one reaches the
// member's user, sign in otherwise.

const FAST = { noCopyMs: 40, switchAfterMs: 15, deadlineMs: 400, pollMs: 5 };

function member(over: Partial<Member>): Member {
  return { _id: "m", user_id: "u", name: "Armen", linux_user: "petrosian", status: "ready", device_id: "dev-1", online: true, claude_signed_in: false, usage: null, is_admin: false, ...over };
}

function fakeBackend() {
  const calls: Array<{ fn: unknown; args: any }> = [];
  const api = { accountSwitch: { requestAccountSwitch: "requestAccountSwitch" } };
  return { calls, b: { token: "t", api, client: { mutation: async (fn: unknown, args: any) => { calls.push({ fn, args }); return {}; } } } as any };
}

/** Each read returns the next row; the last repeats. */
function rows(...seq: Member[]) {
  let i = 0;
  return async () => ({ row: seq[Math.min(i++, seq.length - 1)] });
}

describe("claudeFromPool", () => {
  test("no pooled account can reach the user: false at once, nothing switched", async () => {
    const { b, calls } = fakeBackend();
    const t0 = Date.now();
    expect(await claudeFromPool(b, rows(member({ pool_expected: false })), "box", FAST)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(FAST.noCopyMs);
    expect(calls).toEqual([]);
  });

  test("the daemon starts on a copy by itself: true, no switch asked", async () => {
    const { b, calls } = fakeBackend();
    const ok = await claudeFromPool(b, rows(member({ pool_expected: true }), member({ pool_expected: true, claude_signed_in: true, claude_email: "a@x.com" })), "box", FAST);
    expect(ok).toBe(true);
    expect(calls).toEqual([]);
  });

  test("copies arrive but the daemon has not started: after switchAfterMs it switches the device onto one, once", async () => {
    const { b, calls } = fakeBackend();
    let signedIn = false;
    const find = async () => ({ row: member({ pool_expected: true, pool_accounts: ["a@x.com", "b@x.com"], claude_signed_in: signedIn }) });
    const run = claudeFromPool(b, find, "box", FAST);
    setTimeout(() => { signedIn = true; }, 100);
    expect(await run).toBe(true);
    expect(calls).toEqual([{ fn: "requestAccountSwitch", args: { api_token: "t", device_id: "dev-1", email: "a@x.com", continue_blocked: false } }]);
  });

  test("a pooled account is expected but no copy arrives within noCopyMs: false, for the sign-in", async () => {
    const { b, calls } = fakeBackend();
    expect(await claudeFromPool(b, rows(member({ pool_expected: true })), "box", FAST)).toBe(false);
    expect(calls).toEqual([]);
  });
});
