// Settings > Daemon's Update button as desired state on the device row
// (lib/deviceUpdate.ts): the press writes a request, each beat hands it to the
// daemon, the daemon's run lands on the row, and the row clears itself when
// the machine runs the version asked for.
import { describe, expect, test } from "bun:test";
import { makeFakeDb } from "./testDb";
import { hashToken } from "./apiTokens";
import { daemonHeartbeat } from "./users";
import { performRequestDeviceUpdate, requestDeviceUpdate } from "./devices";
import { selfUpdateBeatPatch, updateRequestFor } from "./lib/deviceUpdate";
import { heartbeatUpdateStatus } from "./lib/heartbeatFields";

const USER = "users_1" as any;
const TOKEN = "laptop-token";

async function fixture(device: Record<string, unknown> = {}) {
  return makeFakeDb({
    users: [{ _id: USER, cli_version: "1.0.0" }],
    api_tokens: [{ _id: "tok_1", user_id: USER, token_hash: await hashToken(TOKEN), name: "laptop", created_at: 1, last_used_at: 1 }],
    devices: [{ _id: "dev_1", user_id: USER, device_id: "laptop", label: "MacBook", platform: "darwin", last_seen: Date.now(), cli_version: "1.0.0", update_available: "1.1.0", ...device }],
    daemon_commands: [],
    system_config: [],
    team_memberships: [],
  });
}
const ctx = (db: any) => ({ db, auth: { getUserIdentity: async () => null }, scheduler: { runAfter: async () => {} } });
const press = (db: any) => (requestDeviceUpdate as any)._handler(ctx(db), { api_token: TOKEN, device_id: "laptop" });
const beat = (db: any, over: Record<string, unknown> = {}) =>
  (daemonHeartbeat as any)._handler(ctx(db), {
    api_token: TOKEN, version: "1.0.0", platform: "darwin", pid: 1, device_id: "laptop", can_self_update: true, distribution: "installer", ...over,
  });
const row = (db: any) => db._tables.devices[0];

describe("requestDeviceUpdate", () => {
  test("writes the request on the row; a daemon that reads it gets no command", async () => {
    const db = await fixture({ can_self_update: true });
    await press(db);
    expect(row(db)).toMatchObject({ update_state: "requested", update_requested_version: "1.1.0" });
    expect(db._tables.daemon_commands).toHaveLength(0);
  });

  test("an older daemon (no can_self_update reported) also gets force_update", async () => {
    const db = await fixture();
    await press(db);
    expect(db._tables.daemon_commands.map((c: any) => c.command)).toEqual(["force_update"]);
  });

  test("an install that cannot replace its binary is refused with the reason", async () => {
    const db = await fixture({ can_self_update: false, distribution: "source" });
    await expect(press(db)).rejects.toThrow(/runs from source/);
    expect(row(db).update_state).toBeUndefined();
  });
});

describe("the request through heartbeats", () => {
  test("beat carries the request, the run's failure lands on the row, a later press supersedes it, and the matching version clears it", async () => {
    const db = await fixture({ can_self_update: true });
    await press(db);
    const at = row(db).update_requested_at;
    const r1 = await beat(db);
    expect(r1.update_request).toEqual({ version: "1.1.0", at });

    await beat(db, { update_status: { state: "installing", at } });
    expect(row(db).update_state).toBe("installing");
    const r2 = await beat(db, { update_status: { state: "failed", error: "download_curl_22", at } });
    expect(row(db)).toMatchObject({ update_state: "failed", update_error: "download_curl_22" });
    expect(r2.update_request).toBeUndefined();

    // Pressed again: the stale failure the daemon still reports must not win.
    await new Promise((r) => setTimeout(r, 2));
    await press(db);
    await beat(db, { update_status: { state: "failed", error: "download_curl_22", at } });
    expect(row(db).update_state).toBe("requested");

    await beat(db, { version: "1.1.0" });
    expect(row(db).update_state).toBeUndefined();
    expect(row(db).update_requested_at).toBeUndefined();
  });

  test("a cached '' from before the request leaves it open and hands it over; the daemon's read for it clears it", async () => {
    // union-line-1, 2026-11-24: two presses after 1.1.273 shipped, each cleared
    // on the next beat by a check made before the release, unseen by the daemon.
    const db = await fixture({ can_self_update: true, update_available: undefined });
    await press(db);
    const at = row(db).update_requested_at;
    const r1 = await beat(db, { update_available: "", update_checked_for: 0 });
    expect(r1.update_request).toEqual({ version: "latest", at });
    expect(row(db).update_state).toBe("requested");

    const r2 = await beat(db, { update_available: "", update_checked_for: at });
    expect(r2.update_request).toBeUndefined();
    expect(row(db).update_requested_at).toBeUndefined();
  });

  test("once a run for the request started, the restarted daemon's first '' clears it", async () => {
    const db = await fixture({ can_self_update: true, update_available: undefined });
    await press(db);
    const at = row(db).update_requested_at;
    await beat(db, { update_available: "1.1.0", update_checked_for: at, update_status: { state: "installing", at } });
    expect(row(db).update_state).toBe("installing");
    await beat(db, { version: "1.1.0", update_available: "", update_checked_for: 0 });
    expect(row(db).update_requested_at).toBeUndefined();
  });

  test("a request naming its release survives a stale '' from an old daemon and clears when the machine runs it", async () => {
    // 2026-11-24: 1.1.273 out, every machine on 1.1.272 with a cached "" and no
    // update_checked_for; each press was cleared on the next beat, unseen.
    const db = await fixture({ can_self_update: true, update_available: undefined });
    await (requestDeviceUpdate as any)._handler(ctx(db), { api_token: TOKEN, device_id: "laptop", version: "1.1.0" });
    const at = row(db).update_requested_at;
    expect(row(db).update_requested_version).toBe("1.1.0");

    const r1 = await beat(db, { update_available: "" });
    expect(r1.update_request).toEqual({ version: "1.1.0", at });
    expect(row(db).update_state).toBe("requested");

    // A newer release than the one asked for also answers it.
    await beat(db, { version: "1.2.0", update_available: "" });
    expect(row(db).update_requested_at).toBeUndefined();
  });

  test("Settings > Daemon's Update names the release the page read, so a stale '' does not clear it (ct-102439)", async () => {
    const db = await fixture({ can_self_update: true, update_available: "" });
    await performRequestDeviceUpdate(ctx(db) as any, USER, "laptop", "1.1.0");
    expect(row(db).update_requested_version).toBe("1.1.0");
    await beat(db, { update_available: "" });
    expect(row(db).update_state).toBe("requested");
    await beat(db, { version: "1.1.0", update_available: "" });
    expect(row(db).update_requested_at).toBeUndefined();
    // A tab opened before the page named it sends no version, as before.
    await performRequestDeviceUpdate(ctx(db) as any, USER, "laptop");
    expect(row(db).update_state).toBe("requested");
    await expect(performRequestDeviceUpdate(ctx(db) as any, USER, "laptop", "latest")).rejects.toThrow(/Not a release version/);
  });

  test("a daemon that restarts on another version than the one asked for ends the run as failed, saying so", async () => {
    // A stale CDN edge handed the daemon 1.1.0 while the CLI asked for 1.2.0.
    const db = await fixture({ can_self_update: true });
    await (requestDeviceUpdate as any)._handler(ctx(db), { api_token: TOKEN, device_id: "laptop", version: "1.2.0" });
    const at = row(db).update_requested_at;
    const first = { daemon_started_at: 100 };
    await beat(db, { ...first, update_available: "1.2.0", update_status: { state: "installing", at } });
    // A beat the installing daemon built before its run began lands late: no run, same process.
    await beat(db, { ...first, update_available: "1.2.0" });
    expect(row(db).update_state).toBe("installing");
    await beat(db, { ...first, update_available: "1.2.0", update_status: { state: "installing", at } });
    expect(row(db).update_state).toBe("installing");
    await beat(db, { daemon_started_at: 200, version: "1.1.0", update_available: "" });
    expect(row(db)).toMatchObject({ update_state: "failed", update_error: "restarted on 1.1.0, not the 1.2.0 asked for" });
  });

  test("a daemon whose read for the request finds nothing newer fails it with that reason", async () => {
    const db = await fixture({ can_self_update: true });
    await (requestDeviceUpdate as any)._handler(ctx(db), { api_token: TOKEN, device_id: "laptop", version: "1.2.0" });
    const at = row(db).update_requested_at;
    await beat(db, { update_available: "", update_checked_for: 0 });
    expect(row(db).update_state).toBe("requested");
    await beat(db, { update_available: "", update_checked_for: at });
    expect(row(db)).toMatchObject({ update_state: "failed", update_error: "its manifest read found nothing newer than 1.0.0, not the 1.2.0 asked for" });
  });

  test("a version that is not a release is refused", async () => {
    const db = await fixture({ can_self_update: true });
    await expect((requestDeviceUpdate as any)._handler(ctx(db), { api_token: TOKEN, device_id: "laptop", version: "latest" })).rejects.toThrow(/Not a release version/);
    expect(row(db).update_state).toBeUndefined();
  });

  test("reports can_self_update and distribution on the row", async () => {
    const db = await fixture();
    await beat(db, { can_self_update: false, distribution: "source" });
    expect(row(db)).toMatchObject({ can_self_update: false, distribution: "source" });
  });
});

describe("selfUpdateBeatPatch", () => {
  test("a daemon whose own check finds nothing newer clears a 'latest' request", () => {
    const patch = selfUpdateBeatPatch({ update_requested_at: 5, update_state: "requested" }, { version: "1.0.0", update_available: "" });
    expect(patch).toMatchObject({ update_state: undefined, update_requested_at: undefined });
    expect("update_state" in patch).toBe(true);
  });

  test("a '' answers a request only from a read made for it or once its run started; an older daemon's '' always does", () => {
    const req = { update_requested_at: 5, update_state: "requested" as const };
    const nothingNewer = (checkedFor: number | undefined, row: Record<string, unknown> = req) =>
      "update_requested_at" in selfUpdateBeatPatch(row, { version: "1.0.0", update_available: "", update_checked_for: checkedFor });
    expect(nothingNewer(0)).toBe(false);
    expect(nothingNewer(4)).toBe(false);
    expect(nothingNewer(5)).toBe(true);
    expect(nothingNewer(0, { ...req, update_state: "installing" })).toBe(true);
    expect(nothingNewer(0, { ...req, update_state: "failed" })).toBe(true);
    expect(nothingNewer(undefined)).toBe(true);
  });

  test("a request naming its release clears by version order, never on ''", () => {
    const req = { update_requested_at: 5, update_state: "requested" as const, update_requested_version: "1.1.273" };
    const clears = (version: string, row: Record<string, unknown> = req) =>
      "update_requested_at" in selfUpdateBeatPatch(row, { version, update_available: "" });
    expect(clears("1.1.272")).toBe(false);
    expect(clears("1.1.273")).toBe(true);
    expect(clears("1.1.300")).toBe(true);
    expect(clears("1.2.0")).toBe(true);
    // A failed run stays on the row, with its reason, until a new press.
    expect(clears("1.1.272", { ...req, update_state: "failed" })).toBe(false);
  });

  test("no request: nothing to hand to the daemon", () => {
    expect(updateRequestFor({})).toBeUndefined();
    expect(updateRequestFor({ update_requested_at: 5, update_state: "installing" })).toBeUndefined();
  });
});

describe("what a beat says of trigger pins (devices.run_pins)", () => {
  test("is kept through the beats that do not carry it, and dropped by an older release that never sends it", async () => {
    const db = await fixture();
    await beat(db);
    expect(row(db).run_pins).toBeUndefined();
    await beat(db, { version: "1.2.0", run_pins: true });
    expect(row(db).run_pins).toBe(true);
    // The command poll beats too, without the field: on the same release, and first after an update.
    await beat(db, { version: "1.2.0" });
    await beat(db, { version: "1.3.0" });
    expect(row(db).run_pins).toBe(true);
    // Moved back to a release from before it.
    await beat(db, { version: "1.1.0" });
    expect(row(db).run_pins).toBeUndefined();
  });

  test("a run's status of an unknown shape is dropped, and a known one is cut to what the row takes", () => {
    expect(heartbeatUpdateStatus(undefined)).toBeUndefined();
    expect(heartbeatUpdateStatus({ state: "paused" })).toBeUndefined();
    expect(heartbeatUpdateStatus({ state: "failed", error: "x".repeat(600), at: "now" })).toEqual({ state: "failed", error: "x".repeat(500), at: undefined });
    expect(heartbeatUpdateStatus({ state: "installing", at: 5 })).toEqual({ state: "installing", error: undefined, at: 5 });
  });
});
