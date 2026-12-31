import { autoSwitchCheck } from "./accountSwitch";
import { makeFakeDb } from "./testDb";

/** One Mac on a spent account, and the recovery loop over a fake db. */
export function fixture() {
  const now = Date.now();
  const device = {
    _id: "devices_primary", user_id: "users_owner", device_id: "mac", last_seen: now,
    cc_auto_continue: true, cc_auto_switch: false,
    cc_accounts: {
      active_email: "current@example.com", active_since: now - 600_000,
      profiles: [{ name: "current", email: "current@example.com", token: { expires_at: now + 86_400_000 },
        usage: { fetched_at: now - 1_000, session: { percent: 100, resets_at: now + 3_600_000 } } }],
    },
    cc_auto_switch_state: {} as any,
  };
  const conversation = (id: string, kind = "auth", extra = {}) => ({
    _id: id, user_id: "users_owner", session_id: `session-${id}`, agent_type: "claude_code",
    owner_device_id: "mac", pending_api_error: true, pending_api_error_kind: kind,
    pending_api_error_at: now - 30_000, updated_at: now - 30_000, cc_account: "previous", ...extra,
  });
  const tables: Record<string, any[]> = { devices: [device], conversations: [], daemon_commands: [], pending_messages: [] };
  const db = makeFakeDb(tables);
  const scheduled: Array<{ at?: number; delay?: number }> = [];
  const scheduler = {
    async runAt(at: number) { scheduled.push({ at }); },
    async runAfter(delay: number) { scheduled.push({ delay }); },
  };
  const run = () => (autoSwitchCheck as any)._handler({ db, scheduler }, { user_id: "users_owner" });
  return { now, device, conversation, tables, db, scheduler, scheduled, run };
}
