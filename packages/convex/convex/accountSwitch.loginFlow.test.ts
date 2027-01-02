import { describe, expect, test } from "bun:test";
import { completeLoginFlow, reportLoginFlowUrl, requestLoginFlow, submitLoginCode, requestMintToken } from "./accountSwitch";
import { DEVICE_ONLINE_MS, LOGIN_FLOW_STALE_MS } from "./ccAccountsShared";
import { makeFakeDb } from "./testDb";

// A busy daemon lands its beats 60-100s apart, so its row reads "offline" for
// stretches while it is running the very sign-in the person is trying to
// relaunch or finish (Mac mini on team@union.app, 2026-10-15).
function fixture(lastSeenAgo: number) {
  const now = Date.now();
  const device: any = { _id: "devices_mini", user_id: "users_owner", device_id: "mini", last_seen: now - lastSeenAgo,
    cc_accounts: { active_email: "claude5@example.com", profiles: [{ name: "work", email: "work@example.com" }] } };
  const tables = { devices: [device], daemon_commands: [] as any[] };
  const ctx = { db: makeFakeDb(tables), auth: { getUserIdentity: async () => ({ subject: "users_owner|session" }) } };
  return { device, tables, ctx };
}

describe("sign-in flows on a daemon whose beats run late", () => {
  test("relaunch and code paste reach a device just past the online window", async () => {
    const f = fixture(DEVICE_ONLINE_MS + 30_000);
    await (requestLoginFlow as any)._handler(f.ctx, { device_id: "mini", force: true });
    expect(f.device.cc_login_flow).toMatchObject({ status: "pending", email: "claude5@example.com" });
    const started_at = f.device.cc_login_flow.started_at;
    await (submitLoginCode as any)._handler(f.ctx, { device_id: "mini", started_at, code: "abc#state" });
    expect(f.tables.daemon_commands.map((c) => JSON.parse(c.args))).toEqual([{ email: "claude5@example.com", started_at, force: true }, { login_code: "abc#state" }]);
    await (requestMintToken as any)._handler(f.ctx, { device_id: "mini", profile: "work" });
    expect(f.device.cc_mint_flow).toMatchObject({ status: "pending", profile: "work" });
  });

  test("the machine signs in as a saved login of its own when asked, never as a pooled copy", async () => {
    const f = fixture(0);
    f.device.cc_accounts.profiles.push({ name: "pool-ann", email: "ann@example.com", pool_share_id: "s1" });
    await (requestLoginFlow as any)._handler(f.ctx, { device_id: "mini", email: "work@example.com" });
    expect(f.device.cc_login_flow).toMatchObject({ status: "pending", email: "work@example.com" });
    // No profile: the credential becomes the machine's login, not that profile's own.
    expect(f.tables.daemon_commands.map((c) => JSON.parse(c.args))).toEqual([{ email: "work@example.com", started_at: f.device.cc_login_flow.started_at }]);
    for (const email of ["ann@example.com", "nobody@example.com"]) {
      await expect((requestLoginFlow as any)._handler(f.ctx, { device_id: "mini", force: true, email })).rejects.toThrow("not saved");
    }
    expect(f.tables.daemon_commands).toHaveLength(1);
  });

  test("a daemon unseen for a whole flow lifetime is still offline", async () => {
    const f = fixture(LOGIN_FLOW_STALE_MS + 1_000);
    await expect((requestLoginFlow as any)._handler(f.ctx, { device_id: "mini" })).rejects.toThrow("offline");
    await expect((requestMintToken as any)._handler(f.ctx, { device_id: "mini", profile: "work" })).rejects.toThrow("offline");
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("another user's device is never a target", async () => {
    const f = fixture(0);
    f.ctx.auth.getUserIdentity = async () => ({ subject: "users_other|session" });
    await expect((requestLoginFlow as any)._handler(f.ctx, { device_id: "mini" })).rejects.toThrow("offline");
  });
});

describe("adding an account", () => {
  const add = (f: ReturnType<typeof fixture>, args: any = {}) => (requestLoginFlow as any)._handler(f.ctx, { device_id: "mini", add: "claude", ...args });
  // What the daemon is asked, without the attempt it names.
  const sent = (f: ReturnType<typeof fixture>) => f.tables.daemon_commands.map((c) => JSON.parse(c.args)).map(({ started_at: _attempt, ...rest }) => rest);

  test("names no login, and its outcome says which account it became without reviving anything", async () => {
    const f = fixture(0);
    f.device.settings = { adds_accounts: true };
    await add(f);
    expect(f.device.cc_login_flow).toMatchObject({ status: "pending", add: "claude" });
    expect(f.device.cc_login_flow.email).toBeUndefined();
    expect(sent(f)).toEqual([{ add: "claude" }]);
    await (completeLoginFlow as any)._handler(f.ctx, { device_id: "mini", status: "confirmed", email: "new@example.com", profile: "new", already: true, started_at: f.device.cc_login_flow.started_at });
    expect(f.device.cc_login_flow).toMatchObject({ status: "confirmed", add: "claude", profile: "new", already: true, revived: 0 });
    expect(f.tables.daemon_commands).toHaveLength(1);
  });

  test("a Codex sign-in on another device carries the page and its code", async () => {
    const f = fixture(0);
    f.device.settings = { adds_accounts: true };
    await add(f, { add: "codex", open_browser: false });
    expect(sent(f)).toEqual([{ add: "codex", open_browser: false }]);
    await (reportLoginFlowUrl as any)._handler(f.ctx, { device_id: "mini", url: "https://auth.example.com/device", code: "ABCD-EFGH", started_at: f.device.cc_login_flow.started_at });
    expect(f.device.cc_login_flow).toMatchObject({ add: "codex", url: "https://auth.example.com/device", code: "ABCD-EFGH" });
  });

  test("a daemon that would replace its own login is never asked", async () => {
    const f = fixture(0);
    await expect(add(f)).rejects.toThrow("Update codecast");
    expect(f.device.cc_login_flow).toBeUndefined();
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("it joins a running add, and takes over from a sign-in to a saved account", async () => {
    const f = fixture(0);
    f.device.settings = { adds_accounts: true };
    await (requestLoginFlow as any)._handler(f.ctx, { device_id: "mini" });
    await add(f);
    expect(await add(f)).toMatchObject({ already_pending: true });
    expect(sent(f)).toEqual([{ email: "claude5@example.com" }, { add: "claude", force: true }]);
  });

  test("a superseded attempt's late reports leave the one that replaced it alone", async () => {
    const f = fixture(0);
    f.device.settings = { adds_accounts: true };
    await add(f);
    const first = f.device.cc_login_flow.started_at;
    // Start over, a moment later, on the other provider.
    f.device.cc_login_flow.started_at = first - 1_000;
    await add(f, { add: "codex" });
    const replacement = { ...f.device.cc_login_flow };
    expect(JSON.parse(f.tables.daemon_commands[1].args).started_at).toBe(replacement.started_at);
    const late = { device_id: "mini", started_at: first - 1_000 };
    await (reportLoginFlowUrl as any)._handler(f.ctx, { ...late, url: "https://claude.example.com/authorize" });
    expect(await (completeLoginFlow as any)._handler(f.ctx, { ...late, status: "confirmed", email: "new@example.com", profile: "new" })).toEqual({ revived: 0 });
    // One that says no attempt is from a daemon that runs no adds. Without a profile it would revive sessions first.
    await (completeLoginFlow as any)._handler(f.ctx, { device_id: "mini", status: "confirmed", email: "work@example.com" });
    expect(f.device.cc_login_flow).toEqual(replacement);
    expect(f.tables.daemon_commands).toHaveLength(2);
  });

  test("a daemon from before attempts were named still ends a plain sign-in", async () => {
    const f = fixture(0);
    await (requestLoginFlow as any)._handler(f.ctx, { device_id: "mini", profile: "work" });
    await (completeLoginFlow as any)._handler(f.ctx, { device_id: "mini", status: "rejected", reason: "closed", profile: "work" });
    expect(f.device.cc_login_flow).toMatchObject({ status: "rejected", reason: "closed" });
  });
});
