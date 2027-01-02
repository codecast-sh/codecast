// A session under a Codex profile runs on that profile's own login, and its
// limits are not metered per profile yet: its park says nothing about the
// machine's login, so the machine's reset credit is not spent on it and a
// continue is not tried on its account. (A Codex sign-in park is never listed for
// recovery at all, so the limit park is the one to cover.)

import { describe, expect, test } from "bun:test";
import { autoSwitchCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

function fixture(park: Record<string, unknown>) {
  const now = Date.now();
  const session = {
    _id: "conversations_codex", user_id: "users_owner", session_id: "s-codex", agent_type: "codex",
    owner_device_id: "mac", updated_at: now - 30_000,
    pending_api_error: true, pending_api_error_at: now - 30_000, ...park,
  };
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_switch: true,
    settings: { codex_reset_credit_auto: true },
    codex_accounts: {
      active_email: "here@example.com", active_since: now - 3_600_000,
      profiles: [{ name: "here", email: "here@example.com", usage: { fetched_at: now, reset_credits: { available: 2 } } }],
    },
    cc_accounts: {
      active_email: "here@example.com", active_since: now - 3_600_000, fleet_store: true,
      profiles: [{ name: "here", email: "here@example.com", usage: { fetched_at: now - 1_000, session: { percent: 10, resets_at: now + 3_600_000 }, weekly: { percent: 50, resets_at: now + 86_400_000 } } }],
    },
    cc_auto_switch_state: {} as any,
  };
  const tables: Record<string, any[]> = { devices: [device], conversations: [session], daemon_commands: [], pending_messages: [] };
  const db = makeFakeDb(tables);
  const scheduler = { async runAt() {}, async runAfter() {} };
  const run = (fn: any) => fn._handler({ db, scheduler }, { user_id: "users_owner" });
  return { tables, run };
}

describe("account recovery leaves a Codex profile session's park alone", () => {
  test("a limit park does not spend the machine's reset credit or continue on its account", async () => {
    const control = fixture({ pending_api_error_kind: "limit" });
    expect(await control.run(autoSwitchCheck)).toMatchObject({ acted: "redeem_reset_credit", profile: "here" });
    expect(control.tables.daemon_commands).toHaveLength(1);

    const f = fixture({ pending_api_error_kind: "limit", codex_profile: "work" });
    expect(await f.run(autoSwitchCheck)).toMatchObject({ acted: "nothing_blocked" });
    expect(f.tables.daemon_commands).toHaveLength(0);
    expect(f.tables.conversations[0].pending_api_error).toBe(true);
  });

  test("a sign-in park gets no restart, switch or reset credit, profile or not", async () => {
    // The machine's own login waits for its account to answer (codexLoginServes); a profile's is not the machine's.
    for (const [park, acted] of [[{ pending_api_error_kind: "auth" }, "exhausted"], [{ pending_api_error_kind: "auth", codex_profile: "work" }, "nothing_blocked"]] as const) {
      const f = fixture(park);
      expect(await f.run(autoSwitchCheck)).toMatchObject({ acted });
      expect(f.tables.daemon_commands).toHaveLength(0);
    }
  });
});
