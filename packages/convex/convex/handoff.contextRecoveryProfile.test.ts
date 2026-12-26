import { describe, expect, test } from "bun:test";
import { applyContextRecovery } from "./handoff";
import { makeFakeDb } from "./testDb";

const USER = "users_owner";
const CONV = "conversations_profiled";
const PARKED_AT = 1_700_000_000_000;

// A brief is the rung after a recent rebuild.
function seed(devices: Record<string, unknown>[], mode: "rebuild" | "brief", extra: Record<string, unknown> = {}) {
  return makeFakeDb({
    conversations: [{
      _id: CONV,
      user_id: USER,
      short_id: "jx7prof",
      title: "On a profile",
      session_id: "4b1c2d3e-0000-4000-8000-000000000002",
      agent_type: "claude_code",
      claude_profile: "claude-go",
      owner_device_id: "laptop",
      project_path: "/repo",
      git_root: "/repo",
      message_count: 2,
      status: "active",
      updated_at: 1,
      pending_api_error: true,
      pending_api_error_kind: "context",
      pending_api_error_at: PARKED_AT,
      ...(mode === "brief" ? { context_recovered_at: Date.now() - 60_000, context_recovery_mode: "rebuild" } : {}),
      ...extra,
    }],
    messages: [],
    pending_messages: [],
    daemon_commands: [],
    devices,
    anchors: [],
  });
}

const laptop = (profiles: string[]) => ({
  _id: "devices_laptop",
  user_id: USER,
  device_id: "laptop",
  claude_profiles: { hash: "h", collected_at: 1, can_launch: true, profiles: profiles.map((id) => ({ id, models: [] })) },
});

const apply = (db: any, mode: "rebuild" | "brief") =>
  (applyContextRecovery as any)._handler({ db, scheduler: { runAfter: async () => {} } }, { conversation_id: CONV, prompt: "recover", mode, parked_at: PARKED_AT });

describe("context recovery of a Claude provider profile session", () => {
  for (const mode of ["rebuild", "brief"] as const) {
    test(`${mode}: a machine without the profile leaves the park and the queue as they were`, async () => {
      const db = seed([laptop([])], mode);
      const recoveredAt = ((await db.get(CONV as any)) as any).context_recovered_at;
      expect(await apply(db, mode)).toEqual({ recovered: false });
      const conv: any = await db.get(CONV as any);
      expect(conv.pending_api_error).toBe(true);
      expect(conv.pending_api_error_at).toBe(PARKED_AT);
      expect(conv.context_recovered_at).toBe(recoveredAt);
      expect(conv.session_error).toContain("claude-go");
      expect(await db.query("pending_messages").collect()).toEqual([]);
      expect(await db.query("daemon_commands").collect()).toEqual([]);
    });

    test(`${mode}: a machine that has it recovers as usual`, async () => {
      const db = seed([laptop(["claude-go"])], mode);
      expect((await apply(db, mode)).recovered).toBe(true);
      expect((await db.query("pending_messages").collect()).map((p: any) => p.content)).toEqual(["recover"]);
      expect((await db.query("daemon_commands").collect()).length).toBeGreaterThan(0);
    });
  }

  test("a trigger's pinned profile that the machine lacks is refused on the session without its id, which the session's readers do not own", async () => {
    const db = seed([laptop([])], "rebuild", { cc_pin_fixed: true });
    expect(await apply(db, "rebuild")).toEqual({ recovered: false });
    const said = ((await db.get(CONV as any)) as any).session_error;
    expect(said).toContain("The profile this trigger is pinned to");
    expect(said).not.toContain("claude-go");
  });
});
