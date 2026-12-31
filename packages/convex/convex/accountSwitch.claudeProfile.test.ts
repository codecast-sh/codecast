// A session under a Claude provider profile runs on its provider's credentials:
// its limit or sign-in park is no evidence about the machine's Claude account,
// so it never restarts, switches or announces anything about one.

import { describe, expect, test } from "bun:test";
import { autoSwitchCheck, blockedNotifyCheck } from "./accountSwitch";
import { runningClaudeModels } from "./lib/runningModels";
import { authRestartAttemptKey } from "./ccAccountsShared";
import { makeFakeDb } from "./testDb";

function fixture(park: Record<string, unknown>, opts: { attempted?: boolean } = {}) {
  const now = Date.now();
  const usage = (percent: number) => ({
    fetched_at: now - 1_000,
    session: { percent: 10, resets_at: now + 3_600_000 },
    weekly: { percent, resets_at: now + 86_400_000 },
  });
  const session = {
    _id: "conversations_go", user_id: "users_owner", session_id: "s-go", agent_type: "claude_code",
    owner_device_id: "mac", updated_at: now - 30_000, model: "glm-5.4",
    pending_api_error: true, pending_api_error_at: now - 30_000, ...park,
  };
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_switch: true,
    cc_accounts: {
      active_email: "here@example.com", active_since: now - 3_600_000, fleet_store: true,
      profiles: [
        { name: "here", email: "here@example.com", usage: usage(50) },
        { name: "roomy", email: "roomy@example.com", usage: usage(20) },
      ],
    },
    // An auth park already restarted once is a dead login, which switches accounts.
    cc_auto_switch_state: (opts.attempted ? { attempts: [{ profile: authRestartAttemptKey(session._id), at: now - 120_000 }] } : {}) as any,
  };
  const tables: Record<string, any[]> = { devices: [device], conversations: [session], daemon_commands: [], pending_messages: [] };
  const db = makeFakeDb(tables);
  const scheduler = { async runAt() {}, async runAfter() {} };
  const run = (fn: any) => fn._handler({ db, scheduler }, { user_id: "users_owner" });
  return { now, tables, db, run };
}

const PROFILE = { claude_profile: "claude-go" };

describe("account recovery leaves a provider profile session's park alone", () => {
  for (const kind of ["auth", "limit"]) {
    test(`a ${kind} park neither restarts nor switches anything`, async () => {
      const control = fixture({ pending_api_error_kind: kind, model: "claude-opus-5-5" });
      await control.run(autoSwitchCheck);
      expect(control.tables.daemon_commands.length).toBeGreaterThan(0);

      const f = fixture({ pending_api_error_kind: kind, ...PROFILE });
      expect(await f.run(autoSwitchCheck)).toMatchObject({ acted: "nothing_blocked" });
      expect(f.tables.daemon_commands).toHaveLength(0);
      expect(f.tables.conversations[0].pending_api_error).toBe(true);
    });
  }

  test("a sign-in that keeps failing never switches the fleet account", async () => {
    const control = fixture({ pending_api_error_kind: "auth" }, { attempted: true });
    expect(await control.run(autoSwitchCheck)).toMatchObject({ acted: "switch", profile: "roomy" });
    const f = fixture({ pending_api_error_kind: "auth", ...PROFILE }, { attempted: true });
    expect(await f.run(autoSwitchCheck)).toMatchObject({ acted: "nothing_blocked" });
    expect(f.tables.daemon_commands).toHaveLength(0);
  });

  test("its park raises no account notice", async () => {
    const control = fixture({ pending_api_error_kind: "auth" });
    expect(await control.run(blockedNotifyCheck)).toMatchObject({ reason: "no_user" });
    const f = fixture({ pending_api_error_kind: "auth", ...PROFILE });
    expect(await f.run(blockedNotifyCheck)).toEqual({ notified: false, reason: "nothing_blocked" });
  });

  test("a fork of it into another agent keeps that agent's recovery", async () => {
    const f = fixture({ pending_api_error_kind: "limit", agent_type: "codex", ...PROFILE });
    expect(await f.run(blockedNotifyCheck)).toMatchObject({ reason: "no_user" });
  });

  test("its models stay out of the fleet's model vote", async () => {
    const f = fixture({ pending_api_error: false, ...PROFILE });
    const row = (id: string, extra: Record<string, unknown>) => ({
      _id: id, user_id: "users_owner", agent_type: "claude_code", updated_at: f.now - 1_000, ...extra,
    });
    f.tables.conversations.push(
      row("conversations_child", { model: "kimi-k3.1-pro", parent_conversation_id: "conversations_go" }),
      row("conversations_claude", { model: "claude-fable-5-2" }),
    );
    const alone = makeFakeDb({ conversations: [row("conversations_claude", { model: "claude-fable-5-2" })] });
    expect(await runningClaudeModels({ db: f.db }, "users_owner" as any, f.now))
      .toEqual(await runningClaudeModels({ db: alone }, "users_owner" as any, f.now));
  });
});
