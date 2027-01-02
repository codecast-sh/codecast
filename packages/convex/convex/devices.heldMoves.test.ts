import { expect, setDefaultTimeout, test } from "bun:test";
import { convexTest } from "convex-test";
import { api } from "./_generated/api";
import schema from "./schema";
import { performMoveSessionToDevice, performReparentSessionToDevice } from "./devices";
import { moveRefusalAmong } from "./lib/machineChange";
import { allModules } from "./testModules.testkit";

setDefaultTimeout(30_000);

// The single moves ("Run on this device", "Move to a cloud host") skip the
// batch planner, so they ask the same question of the machines themselves.
async function setup(reserved_for: string | undefined, on: "kept" | "mac" | "desk") {
  const t = convexTest(schema, allModules);
  const now = Date.now();
  const { user, conv } = await t.run(async (ctx) => {
    const user = await ctx.db.insert("users", {});
    const machine = (device_id: string, more: object = {}) => ctx.db.insert("devices", { user_id: user, device_id, label: device_id, platform: "darwin", last_seen: now, ...more });
    await machine("mac");
    await machine("desk");
    await machine("kept", { is_remote: true, platform: "linux", reserved_for });
    const conv = await ctx.db.insert("conversations", { user_id: user, session_id: "s1", owner_device_id: on, agent_type: "claude_code", status: "active", is_private: true, message_count: 1, started_at: now, updated_at: now });
    return { user, conv };
  });
  const authed = t.withIdentity({ subject: user });
  return {
    reassign: (device_id: string) => authed.mutation(api.devices.reassignToDevice, { conversation_id: conv, device_id }),
    toRemote: (to_device_id: string) => authed.mutation(api.devices.moveToRemote, { conversation_id: conv, to_device_id }),
    // What a role's move and a transfer's last step call, past the planner and the mutations above.
    reparent: (device_id: string) => t.run((ctx) => performReparentSessionToDevice(ctx, user, { session_id: conv, device_id })),
    flip: (owner_device_id: string) => t.run((ctx) => performMoveSessionToDevice(ctx, user, { conversation_id: conv, owner_device_id, project_path: "/x" })),
    set: (device_id: string, fields: object) => t.run(async (ctx) => {
      const d = (await ctx.db.query("devices").collect()).find((x) => x.device_id === device_id)!;
      await ctx.db.patch(d._id, fields);
    }),
    after: () => t.run(async (ctx) => ({ owner: (await ctx.db.get(conv))!.owner_device_id, commands: (await ctx.db.query("daemon_commands").collect()).map((c) => c.command) })),
  };
}

const cloud_host = { managed_by: "mac", instance_id: "i-1", provider: "aws", state: "running", images: [], logins_held: [], at: 1 };

const HELD: Array<[string, string]> = [["records, until lifted", "kept for its records"], ["off: account blocked", "switched off on purpose"]];

for (const [reserved_for, why] of HELD) {
  const staysThere = reserved_for.startsWith("off");
  test(`a machine reserved as "${reserved_for}" takes no session by a single move${staysThere ? " and gives up none" : ", and lets its own go"}`, async () => {
    const leaving = await setup(reserved_for, "kept");
    if (staysThere) await expect(leaving.reassign("mac")).rejects.toThrow(why);
    const joining = await setup(reserved_for, "mac");
    await expect(joining.reassign("kept")).rejects.toThrow(why);
    await expect(joining.toRemote("kept")).rejects.toThrow(why);
    for (const move of ["reparent", "flip"] as const) {
      if (staysThere) await expect(leaving[move]("mac")).rejects.toThrow(why);
      await expect(joining[move]("kept")).rejects.toThrow(why);
    }
    if (!staysThere) await leaving.reassign("mac");
    expect((await leaving.after()).owner).toBe(staysThere ? "kept" : "mac");
    expect(await joining.after()).toEqual({ owner: "mac", commands: [] });
  });

  test(`a machine reserved as "${reserved_for}": resuming on it is no move`, async () => {
    const s = await setup(reserved_for, "kept");
    if (staysThere) await expect(s.toRemote("desk")).rejects.toThrow(why);
    await s.reassign("kept");
    expect(await s.after()).toEqual({ owner: "kept", commands: ["resume_session"] });
  });
}

test("a laptop switched off on purpose is not asked to send a session whose own machine is offline", async () => {
  for (const [reserved_for] of HELD.filter(([r]) => r.startsWith("off"))) {
    const s = await setup(undefined, "desk");
    await s.set("desk", { last_seen: 0 });
    await s.set("mac", { reserved_for });
    await expect(s.toRemote("kept")).rejects.toThrow("No online source device");
    expect(await s.after()).toEqual({ owner: "desk", commands: [] });
    await s.set("mac", { reserved_for: undefined });
    await s.toRemote("kept");
    expect((await s.after()).commands).toEqual(["move_to_device"]);
  }
});

test("any other reservation, or none, holds no single move", async () => {
  for (const other of ["Union CI", undefined]) {
    const leaving = await setup(other, "kept");
    await leaving.reassign("mac");
    expect((await leaving.after()).owner).toBe("mac");
    const joining = await setup(other, "mac");
    await joining.toRemote("kept");
    expect((await joining.after()).commands).toEqual(["move_to_device"]);
    for (const move of ["reparent", "flip"] as const) {
      const s = await setup(other, "kept");
      await s[move]("mac");
      expect((await s.after()).owner).toBe("mac");
      await s[move]("kept");
      expect((await s.after()).owner).toBe("kept");
    }
  }
});

// One cloud machine can have several device rows. Switched off under any of them, no session leaves it, whichever row comes first.
test("a machine kept for its records under one id and switched off under another gives up no session", async () => {
  const row = (device_id: string, reserved_for?: string) => ({ device_id, label: device_id, reserved_for, cloud_host: { instance_id: "i-1" } });
  const records = row("kept", "records"), off = row("old", "off: account blocked"), open = row("new");
  for (const devices of [[records, off, open], [off, records, open], [open, records, off]]) for (const from of ["kept", "new", "old"])
    expect(moveRefusalAmong([...devices, { device_id: "mac", label: "mac" }], { from, to: "mac" })).toContain("switched off on purpose");
  const s = await setup("records", "kept");
  await s.set("kept", { cloud_host });
  await s.set("desk", { cloud_host, reserved_for: "off: account blocked" });
  await expect(s.reassign("mac")).rejects.toThrow("switched off on purpose");
  expect((await s.after()).owner).toBe("kept");
  await s.set("desk", { reserved_for: undefined });
  await s.reassign("mac");
  expect((await s.after()).owner).toBe("mac");
});
