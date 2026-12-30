// On 2026-12-30 a session still running on a spent account was refused there after its Mac had moved on. Its row
// already named the new account, so the pass took the refusal for the new one's, at 2% of its week, and moved the Mac
// onto an account at 96%, restarting the sessions.
import { expect, test } from "bun:test";
import { fixture } from "./accountSwitch.recovery.testkit";

const HOUR = 3_600_000;

function mac() {
  const f = fixture();
  const week = (percent: number, hours: number) => ({ fetched_at: f.now - 1_000, weekly: { percent, resets_at: f.now + hours * HOUR } });
  const window = (percent: number, hours: number) => ({ session: { percent, resets_at: f.now + hours * HOUR } });
  const token = { expires_at: f.now + 90 * 24 * HOUR };
  const reset = { roomy: f.now + 160 * HOUR, spent: f.now + 164 * HOUR };
  Object.assign(f.device, {
    cc_auto_switch: true,
    cc_accounts: {
      active_email: "roomy@example.com", active_since: f.now - 14 * 60_000,
      profiles: [
        { name: "roomy", email: "roomy@example.com", token, usage: { ...week(2, 160), ...window(2, 1) } },
        { name: "spent", email: "spent@example.com", token, usage: { ...week(100, 164), ...window(100, 2) } },
        { name: "nearly", email: "nearly@example.com", token, usage: week(96, 100) },
      ],
    },
  });
  const park = (limit_resets?: number[], sessionHours?: number) => f.tables.conversations.push(f.conversation("conversations_a", "limit", {
    cc_account: "roomy", limit_resets,
    ...(sessionHours ? { session_limit: { until: f.now + sessionHours * HOUR, at: f.now - 30_000 } } : {}),
  }));
  return { ...f, reset, park };
}

test("a session refused on the account its machine has left goes on where the machine is", async () => {
  const f = mac();
  f.park([f.reset.spent]);
  expect(await f.run()).toMatchObject({ acted: "continue" });
});

test.each([["names the machine's own account", true], ["names no account", false]])("a refusal that %s still moves the machine", async (_name, named) => {
  const f = mac();
  f.park(named ? [f.reset.spent, f.reset.roomy] : []);
  expect(await f.run()).toMatchObject({ acted: "switch", profile: "nearly" });
});

test("with no reading of the machine's own week, the banner proves nothing", async () => {
  const f = mac();
  delete (f.device.cc_accounts.profiles[0].usage as any).weekly;
  f.park([f.reset.spent]);
  expect(await f.run()).not.toMatchObject({ acted: "continue" });
});

test.each([["alone", false], ["beside its spent week", true]])("a 5 hour refusal on the account the machine has left, %s, leaves the machine where it is", async (_name, week) => {
  const f = mac();
  f.park(week ? [f.reset.spent] : [], 2);
  expect(await f.run()).toMatchObject({ acted: "continue" });
});

test.each([["alone", false], ["after an older weekly one elsewhere", true]])("a 5 hour refusal on the machine's own account, %s, still moves it", async (_name, week) => {
  const f = mac();
  f.park(week ? [f.reset.spent] : [], 1);
  expect(await f.run()).toMatchObject({ acted: "switch", profile: "nearly" });
});

test("a 5 hour refusal that no one account explains still moves the machine", async () => {
  const f = mac();
  f.device.cc_accounts.profiles.push({ ...f.device.cc_accounts.profiles[1], name: "twin", email: "twin@example.com" });
  f.park([f.reset.spent], 2);
  expect(await f.run()).toMatchObject({ acted: "switch", profile: "nearly" });
});
