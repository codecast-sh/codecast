// A move whose destination has not run its resume yet reads as queued on the
// session's own row (`cast sessions <id>`), so nobody takes it for a failure
// (jx78vnc read `cast migrate move`'s "has not answered within 60s" as one).
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { api } from "./_generated/api";
import { DAEMON_COMMAND_TTL_MS } from "@codecast/shared/contracts";
import { TOKEN, world } from "./workQueue.testkit";

setDefaultTimeout(60_000);
afterEach(() => setSystemTime());

describe("a session moved to a machine that has not picked it up", () => {
  test("its named row says queued, then picked up, and nothing once the resume ran or expired", async () => {
    const w = await world({ machines: [{ id: "mac" }, { id: "m2" }] });
    const id = await w.conv("moved", { owner_device_id: "mac", message_count: 3 });
    const moved = await w.t.mutation(api.devices.reassignToDevice, { api_token: TOKEN, conversation_id: String(id), device_id: "m2", allow_cross_user: false });
    const named = async () => (await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, session_ids: [String(id)] }))
      .sessions.find((s: any) => String(s.id) === String(id));

    expect((await named()).resume_queued).toMatchObject({ machine: "m2", picked_up: false });
    // The whole inbox does not read the command queue: it would re-run on every command.
    const all = await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, show_all: true });
    expect(all.sessions.find((s: any) => String(s.id) === String(id))?.resume_queued).toBeUndefined();

    await w.t.run((ctx) => ctx.db.patch(moved.command_id, { claimed_at: Date.now(), claimed_device: "m2" }));
    expect((await named()).resume_queued).toMatchObject({ machine: "m2", picked_up: true });

    await w.t.run((ctx) => ctx.db.patch(moved.command_id, { executed_at: Date.now(), result: "{}" }));
    expect((await named()).resume_queued).toBeUndefined();
  });

  test("a resume past the command TTL is no longer queued: nothing will run it", async () => {
    const w = await world({ machines: [{ id: "mac" }, { id: "m2", online: false }] });
    const id = await w.conv("moved", { owner_device_id: "mac", message_count: 3 });
    await w.t.mutation(api.devices.reassignToDevice, { api_token: TOKEN, conversation_id: String(id), device_id: "m2", allow_cross_user: false });
    const named = async () => (await w.t.query(api.conversations.inboxForCLI, { api_token: TOKEN, session_ids: [String(id)] }))
      .sessions.find((s: any) => String(s.id) === String(id));
    expect((await named()).resume_queued).toMatchObject({ machine: "m2", picked_up: false });
    setSystemTime(new Date(Date.now() + DAEMON_COMMAND_TTL_MS + 1_000));
    expect((await named()).resume_queued).toBeUndefined();
  });
});
