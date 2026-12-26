// #602 round 4: a trial's quota names the account its runs use. That account's name is its login address when it has no
// other, so it goes only to the person who turned the trial on, and every other reader, and every text a pass stores,
// gets the device.
import { describe, expect, test } from "bun:test";
import { hideWorld } from "./hideEmail.testkit";
import { quotaHold, trialQuota } from "./lineTrial";

const NOW = 5_000_000;
const LOGIN = "login.owner@example.dev";

async function quotaAs(viewer: "owner" | "teammate" | "nobody", profileName: string) {
  const w = await hideWorld(false);
  return w.t.run(async (ctx) => {
    const project = await ctx.db.insert("projects", { title: "Trial", workspace: `team:${w.team}`, line_trial: { since: 1, by: w.ada } } as any);
    await ctx.db.insert("devices", {
      user_id: w.ada, device_id: "mac-1", label: "Studio",
      cc_accounts: {
        active_email: LOGIN,
        profiles: [{ name: profileName, email: LOGIN, usage: { fetched_at: NOW - 1000, session: { percent: 97, resets_at: NOW + 3_600_000 }, weekly: { percent: 10, resets_at: NOW + 86_400_000 } } }],
      },
    } as any);
    const row = await ctx.db.get(project);
    const id = viewer === "owner" ? w.ada : viewer === "teammate" ? w.max : null;
    return trialQuota(ctx as any, row as any, ["mac-1"], ["claude"], NOW, id as any);
  });
}

describe("the account a trial's runs use", () => {
  for (const profileName of ["work", LOGIN]) {
    test(`only the person who turned the trial on reads its account name (profile named ${profileName === LOGIN ? "as the address" : "work"})`, async () => {
      expect((await quotaAs("owner", profileName))[0].account).toBe(profileName);
      for (const viewer of ["teammate", "nobody"] as const) {
        const [row] = await quotaAs(viewer, profileName);
        expect(row.account).toBe("the Studio account");
        expect(JSON.stringify(row)).not.toContain("login.owner");
      }
    });
  }

  test("the hold a pass stores is built from the device, never the login", async () => {
    // a pass stores the hold from a quota nobody read as: no viewer
    const quota = await quotaAs("nobody", LOGIN);
    const hold = quotaHold(quota, NOW);
    expect(hold).toBe("quota 97% on the Studio account (claude): runs wait for its reset in 1h");
    expect(hold).not.toContain("login.owner");
  });
});
