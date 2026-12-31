// #602 round 4: what a hider's pooled copy, local part and handle give away to someone who guesses or presses.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { shareTail } from "./lib/poolLogins";

const LEAK = /mia\.cole/i;
const now = Date.now();
const MAXE = "max.viewer@example.dev";

async function pooled() {
  const w = await hideWorld(true);
  const share = await w.t.run(async (c: any) => {
    await c.db.patch(w.mia, { name: "Mia" });
    const id = await c.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
    await c.db.insert("devices", {
      user_id: w.max, device_id: "max-box", label: "box", last_seen: now, local_project_roots: ["/p"],
      cc_accounts: { active_email: MAXE, launch_profile: "pool-mia.cole", profiles: [{ name: "pool-mia.cole", email: MIA, pool_share_id: String(id), token: { expires_at: now + 1e9 } }] },
    });
    return id;
  });
  return { ...w, share, label: `pool-mia-${shareTail(String(share))}` };
}

describe("what a pooled copy gives away to a person who presses on it", () => {
  test("the profile sessions launch on reads as the label", async () => {
    const w = await pooled();
    const listed = async (): Promise<any> => w.as(w.max).query((api as any).accountSwitch.listAccountProfiles, {});
    // Without a fleet store the copy runs nothing: sessions are on the machine's login, and the list says so.
    const off = await listed();
    expect(off.devices[0].launch_profile).toBeUndefined();
    expect(JSON.stringify(off)).not.toMatch(LEAK);
    await w.t.run(async (c: any) => {
      const box = (await c.db.query("devices").collect()).find((d: any) => d.device_id === "max-box");
      await c.db.patch(box._id, { cc_accounts: { ...box.cc_accounts, fleet_store: true } });
    });
    const a = await listed();
    expect(a.devices[0].launch_profile).toBe(w.label);
    expect(JSON.stringify(a)).not.toMatch(LEAK);
  });

  test("the answer to a sign-in names the label and the login label, never the stored name", async () => {
    const w = await pooled();
    const r: any = await w.as(w.max).mutation(api.accountSwitch.requestLoginFlow, { device_id: "max-box", profile: w.label });
    expect(r.profile).toBe(w.label);
    expect(JSON.stringify(r)).not.toMatch(LEAK);
  });

  test("a session starts on the listed label, and a refusal names only labels", async () => {
    const w = await pooled();
    const refused = await w.as(w.max).mutation(api.spawn.createSessionFromCli, { prompt: "x", agent_type: "claude_code", project_path: "/p", device: "box", cc_account: "pool-nobody" } as any).then(() => "spawned", (e: any) => String(e.message));
    expect(refused).not.toMatch(LEAK);
    expect(refused).toContain(w.label);
    const ok = await w.as(w.max).mutation(api.spawn.createSessionFromCli, { prompt: "x", agent_type: "claude_code", project_path: "/p", device: "box", cc_account: w.label } as any).then(() => "spawned", (e: any) => String(e.message));
    expect(ok).toBe("spawned");
    const rows: any[] = await w.t.run((c: any) => c.db.query("conversations").collect());
    expect(rows.some((r) => r.cc_account === "pool-mia.cole")).toBe(true); // the machine runs the stored name
  });
});

describe("a guessed local part confirms nobody", () => {
  test("a chat mention of the part before the @ in a Slack row reaches a person who shows it, and nobody who hides it", async () => {
    for (const hide of [true, false]) {
      const w = await hideWorld(hide);
      const ch = await w.t.run(async (c: any) => {
        await c.db.patch(w.mia, { name: "Mia Cole", email: "mcx7@example.dev" });
        await c.db.patch(w.team, { features: { chat: true } });
        await c.db.insert("slack_installations", { workspace_id: "T1", bot_user_id: "B", bot_token: "x", team_id: w.team, installed_by_user_id: w.ada, created_at: 1, updated_at: 1 });
        await c.db.insert("slack_users", { workspace_id: "T1", slack_user_id: "U1", name: "Mia Cole", handle: "mia", email: "mcx7@example.dev", codecast_user_id: w.mia, mapped_by: "email", fetched_at: 1 });
        return c.db.insert("chat_channels", { team_id: w.team, name: "general", created_by: w.max, created_at: 1 });
      });
      const sent: any = await w.as(w.max).mutation(api.chat.sendMessage, { channel_id: ch, content: "@mcx7 hi" });
      const m: any = await w.t.run((c: any) => c.db.get(sent.message_id));
      expect(String(m.mentions?.[0] ?? "") === String(w.mia)).toBe(!hide);
    }
  });
});
