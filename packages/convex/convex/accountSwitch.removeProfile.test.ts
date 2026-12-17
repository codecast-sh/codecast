// Removing the saved profile that is a machine's own login is refused. That
// refusal is an expected answer, so it must reach the person as its sentence:
// a plain Error is replaced by "Server Error" in production (eg-6441, ct-112708).

import { describe, expect, test } from "bun:test";
import { ConvexError } from "convex/values";
import { REFUSED_CODE } from "@codecast/shared/contracts";
import { removeAccountProfile } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

function fixture() {
  const now = Date.now();
  const device: any = {
    _id: "devices_mac", user_id: "users_owner", device_id: "mac", last_seen: now,
    // After a token switch sessions run on "work"; the machine's own login is still "ankit".
    cc_accounts: {
      active_email: "ankit@example.com", launch_profile: "work",
      profiles: [{ name: "ankit", email: "ankit@example.com" }, { name: "work", email: "work@example.com" }],
    },
  };
  const tables = { devices: [device], daemon_commands: [] as any[] };
  const ctx = { db: makeFakeDb(tables), auth: { getUserIdentity: async () => ({ subject: "users_owner|session" }) } };
  return { device, tables, ctx };
}

describe("removing a saved profile", () => {
  test("refusing the machine's own login is a ConvexError carrying its sentence, and changes nothing", async () => {
    const f = fixture();
    let thrown: unknown;
    try {
      await (removeAccountProfile as any)._handler(f.ctx, { name: "ankit", device_id: "mac" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(ConvexError);
    expect((thrown as ConvexError<any>).data.message).toContain("active login");
    // Marked as a refusal, so the console line Convex's client logs for it files no replay issue.
    expect((thrown as ConvexError<any>).data.code).toBe(REFUSED_CODE);
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.device.cc_accounts.profiles.map((p: any) => p.name)).toEqual(["ankit", "work"]);
  });

  test("a profile saved without an email is the machine's login by its name, and is refused too", async () => {
    const f = fixture();
    f.device.cc_accounts.profiles[0] = { name: "ankit" };
    await expect((removeAccountProfile as any)._handler(f.ctx, { name: "ankit", device_id: "mac" })).rejects.toBeInstanceOf(ConvexError);
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("a bad profile name is refused with its sentence", async () => {
    const f = fixture();
    await expect((removeAccountProfile as any)._handler(f.ctx, { name: "../x", device_id: "mac" })).rejects.toBeInstanceOf(ConvexError);
  });

  test("removing another saved profile still queues the removal", async () => {
    const f = fixture();
    await (removeAccountProfile as any)._handler(f.ctx, { name: "work", device_id: "mac" });
    expect(f.tables.daemon_commands).toHaveLength(1);
    expect(f.device.cc_accounts.profiles.map((p: any) => p.name)).toEqual(["ankit"]);
  });
});
