import { describe, expect, test } from "bun:test";
import { fixture } from "./accountSwitch.recovery.testkit";
import { FRESH_STOP_GRACE_MS, graceFreshStop } from "./lib/apiErrorPark";
import { RECOVERY_WAIT_SLACK_MS } from "./lib/recoveryWait";

// Which stops the pass vouches for: placement files those dormant and leaves the rest to the person.
describe("the recovery pass says which stops it continues", () => {
  test("a limit stop waits until the pass looks again", async () => {
    const f = fixture();
    f.tables.conversations.push(f.conversation("a", "limit", { cc_account: undefined }));
    const res: any = await f.run();
    expect(res.next_check_at).toBeGreaterThan(f.now);
    expect(f.tables.conversations[0].recovery_until).toBe(res.next_check_at + RECOVERY_WAIT_SLACK_MS);
  });

  test("recovery off gives a stop back to the person", async () => {
    const f = fixture();
    Object.assign(f.device, { cc_auto_continue: false, cc_auto_switch: false, cc_recovery_ask: false });
    f.tables.conversations.push(f.conversation("a", "limit", { recovery_until: f.now + 9e6 }));
    expect(((await f.run()) as any).acted).toBe("off");
    expect(f.tables.conversations[0].recovery_until).toBeUndefined();
  });

  test("a stop on a machine that is offline is not vouched for", async () => {
    const f = fixture();
    f.tables.conversations.push(f.conversation("here", "limit", { cc_account: undefined }), f.conversation("gone", "limit", { cc_account: undefined, owner_device_id: "asleep" }));
    await f.run();
    expect(f.tables.conversations[0].recovery_until).toBeGreaterThan(f.now);
    expect(f.tables.conversations[1].recovery_until).toBeUndefined();
  });

  test("a stop that just landed waits for the first pass, only with recovery on", async () => {
    const f = fixture();
    f.tables.users = [{ _id: "users_owner", cc_recovery_mode: "auto" }];
    f.tables.conversations.push(f.conversation("a", "limit"));
    await graceFreshStop({ db: f.db }, "users_owner" as any, "a" as any, f.now);
    expect(f.tables.conversations[0].recovery_until).toBe(f.now + FRESH_STOP_GRACE_MS);
    f.tables.users[0].cc_recovery_mode = "off";
    f.tables.conversations.push(f.conversation("b", "limit"));
    await graceFreshStop({ db: f.db }, "users_owner" as any, "b" as any, f.now);
    expect(f.tables.conversations[1].recovery_until).toBeUndefined();
  });
});
