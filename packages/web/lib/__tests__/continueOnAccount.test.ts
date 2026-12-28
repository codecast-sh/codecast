import { afterEach, beforeEach, expect, test } from "bun:test";
import { useInboxStore } from "../../store/inboxStore";
import { codexPoolDevice, continueOnAccount, limitContinueTarget } from "../limitContinue";

// The one-session continue (web's park card, the phone's banner) paints the
// "continue" before the server answers, and takes it back when none was sent.

const ID = "one".padEnd(32, "0");
const before = useInboxStore.getState();
beforeEach(() => useInboxStore.setState({ pendingMessages: {}, blockedReviveRequestedAt: {} }));
afterEach(() => useInboxStore.setState(before, true));

const painted = () => {
  const s = useInboxStore.getState();
  return { messages: (s.pendingMessages[ID] ?? []).length, stamped: ID in s.blockedReviveRequestedAt };
};
async function press(answer: () => Promise<unknown>) {
  useInboxStore.setState({ requestAccountSwitch: answer as any });
  continueOnAccount(ID, { name: "ashley", email: "ashley@example.com" });
  expect(painted()).toEqual({ messages: 1, stamped: true });
  await new Promise((r) => setTimeout(r, 0));
}

test("a session that already recovered keeps no painted continue", async () => {
  await press(async () => ({ devices: 0, conversations: 0, unreachable: 0, command_ids: [] }));
  expect(painted()).toEqual({ messages: 0, stamped: false });
});

test("a refused switch takes the continue back", async () => {
  await press(async () => { throw new Error("No online device has the account"); });
  expect(painted()).toEqual({ messages: 0, stamped: false });
});

test("a queued switch keeps it, and so does a replayed request", async () => {
  await press(async () => ({ devices: 1, conversations: 1, unreachable: 0, command_ids: ["c"] }));
  expect(painted()).toEqual({ messages: 1, stamped: true });
  useInboxStore.setState({ pendingMessages: {}, blockedReviveRequestedAt: {} });
  await press(async () => ({ devices: 1, conversations: 0, unreachable: 0, command_ids: ["c"], replayed: true }));
  expect(painted()).toEqual({ messages: 1, stamped: true });
});

test("a Codex card offers a fresh saved login and routes the selected park through codex_switch", async () => {
  const now = Date.now();
  const profile = (name: string, percent: number) => ({
    name, email: name + "@example.org", usage: { fetched_at: now, session: { percent, resets_at: now + 60000 } },
  });
  const active = profile("active", 100);
  const stale = profile("stale", 1);
  stale.usage.fetched_at -= 31 * 60000;
  const device = {
    device_id: "mac", online: true, codex_switchable: true, profiles: [profile("claude", 0)],
    codex_accounts: { active_email: active.email, profiles: [
      active, stale, { ...profile("reserved", 0), reserved_for: "review" }, profile("next", 20), profile("other", 40),
    ] },
  };
  const target = (overrides = {}, live = true) => limitContinueTarget({ ...device, ...overrides }, now, live, undefined, "codex").best;
  for (const override of [{ codex_switchable: false }, { online: false }, { is_remote: true }]) expect(target(override)).toBeUndefined();
  expect(target({}, false)).toBeUndefined();
  expect(target({ codex_proposal: { profile: "other", from: active.email, to: "other@example.org" } })?.name).toBe("other");
  expect(target()?.name).toBe("next");
  let sent: any;
  useInboxStore.setState({ requestAccountSwitch: async (_id, args) => {
    sent = args;
    return { command_ids: ["command"] };
  } });
  continueOnAccount(ID, target()!);
  expect(sent).toMatchObject({
    device_id: "mac", conversation_ids: [ID], continue_blocked: false,
    codex_switch: { profile: "next", from: active.email, to: "next@example.org" },
  });
  expect(sent.email).toBeUndefined();
  expect(sent.continue_client_ids[ID]).toBeTruthy();
});

test("a host only sees alternatives on a primary sharing its current member and workspace", () => {
  const login = { active_email: "one@example.org", active_uuid: "workspace" };
  const primary = { device_id: "mac", online: true, codex_switchable: true, codex_accounts: login };
  const host = { device_id: "host", online: true, is_remote: true, codex_accounts: { ...login } };
  const devices = [primary, host];
  expect(codexPoolDevice(host, devices)).toBe(primary);
  host.codex_accounts.active_uuid = "different";
  expect(codexPoolDevice(host, devices)).toBe(host);
  host.codex_accounts = { ...login, active_email: "two@example.org" };
  expect(codexPoolDevice(host, devices)).toBe(host);
});
