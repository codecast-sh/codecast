// The live reads of a session (the inbox list, an open conversation) label a pooled account from account_pool_names, a
// row the heartbeat writes only when a machine's copies change, and never from `devices`. The label is the one every
// other read makes from the machines themselves.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { livePoolMasks, ownerPinOverlay, poolMasks } from "./lib/poolLogins";
import { recordPoolNames } from "./lib/poolNames";
import { hashToken } from "./apiTokens";

type P = { name: string; email?: string; pool_share_id?: string };
const accounts = (profiles: P[]) => ({ profiles });

async function world() {
  const w = await hideWorld(true);
  const ids = await w.t.run(async (c: any) => {
    const share = (user_id: any, email: string) => c.db.insert("account_shares", { user_id, provider: "claude", email, holder_device_id: "x", team_id: w.team, shared_at: 1 });
    const kai = await c.db.insert("users", { email: "kai.lund@example.dev", hide_email: true });
    await c.db.insert("team_memberships", { user_id: kai, team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
    return { kai, mias: String(await share(w.mia, MIA)), kais: String(await share(kai, "kai.lund@example.dev")), mine: String(await share(w.max, "max.second@example.dev")) };
  });
  const publish = (device_id: string, profiles: P[]) => w.t.run(async (c: any) => {
    const old = await c.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", w.max).eq("device_id", device_id)).first();
    if (old) await c.db.patch(old._id, { cc_accounts: accounts(profiles) });
    else await c.db.insert("devices", { user_id: w.max, device_id, label: device_id, last_seen: 1, cc_accounts: accounts(profiles) });
    await recordPoolNames(c, w.max as any, device_id, accounts(profiles), old?.cc_accounts);
  });
  const rows = () => w.t.run((c: any) => c.db.query("account_pool_names").collect());
  const both = (name: string, device?: string) => w.t.run(async (c: any) => [(await livePoolMasks(c, w.max as any, [name])).account(name, device), (await poolMasks(c, w.max as any)).account(name, device)]);
  return { ...w, ...ids, publish, rows, both };
}

describe("the live label", () => {
  test("is the one the machines' own rows give, for copies named after a login, after the sharer, and numbered", async () => {
    const w = await world();
    await w.publish("mac", [{ name: "own", email: "max@example.dev" }, { name: "pool-mia.cole", email: MIA, pool_share_id: w.mias }, { name: "pool-teammate", email: "kai.lund@example.dev", pool_share_id: w.kais }]);
    await w.publish("box", [{ name: "pool-teammate", email: MIA, pool_share_id: w.mias }, { name: "pool-teammate-2", email: "kai.lund@example.dev", pool_share_id: w.kais }, { name: "pool-max.second", email: "max.second@example.dev", pool_share_id: w.mine }, { name: "pool-mine", email: "max@example.dev" }]);
    for (const [name, device] of [["pool-mia.cole", "mac"], ["pool-teammate", "mac"], ["pool-teammate", "box"], ["pool-teammate-2", "box"], ["pool-max.second", "box"], ["pool-mine", "box"], ["pool-mia.cole", undefined], ["pool-nobody", "mac"]] as const) {
      const [live, full] = await w.both(name, device);
      expect({ name, device, label: live }).toEqual({ name, device, label: full });
      expect(live).not.toMatch(/mia\.cole|kai|lund/i);
    }
    // One name, two machines, two people: the machine the session runs on decides.
    expect((await w.both("pool-teammate", "mac"))[0]).not.toBe((await w.both("pool-teammate", "box"))[0]);
    expect((await w.both("pool-mine", "box"))[0]).toBe("pool-mine");
  });

  test("hides a login before its machine has reported, and after the share or the copy is gone", async () => {
    const w = await world();
    const [before] = await w.both("pool-mia.cole", "mac");
    expect(before).toMatch(/^pool-teammate-[a-z0-9]{6}$/);
    await w.publish("mac", [{ name: "pool-mia.cole", email: MIA, pool_share_id: w.mias }]);
    expect((await w.both("pool-mia.cole", "mac"))[0]).toBe(before);
    await w.t.run((c: any) => c.db.delete(w.mias as any));
    expect((await w.both("pool-mia.cole", "mac"))[0]).toMatch(/^pool-removed/);
    await w.publish("mac", []);
    expect((await w.both("pool-mia.cole", "mac"))[0]).toBe("pool-removed");
  });

  test("an open conversation reads no device row, and no person's row when the account is the reader's own", async () => {
    const w = await world();
    await w.publish("mac", [{ name: "pool-max.second", pool_share_id: w.mine }, { name: "pool-teammate", pool_share_id: w.kais }]);
    const reads = (cc_account: string) => w.t.run(async (c: any) => {
      const seen: string[] = [];
      const db = new Proxy(c.db, { get: (o: any, k: string) => k === "query" ? (t: string) => { seen.push(t); return o.query(t); } : k === "get" ? (id: any) => { seen.push(`get:${id}`); return o.get(id); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
      const row = await ownerPinOverlay({ db }, { user_id: w.max, cc_account, owner_device_id: "mac" }, w.max, "owner");
      return { seen, account: row.cc_account };
    });
    const mine = await reads("pool-max.second");
    expect(mine.account).toBe("pool-max.second");
    expect(mine.seen).toEqual(["account_pool_names", `get:${w.mine}`]);
    const kais = await reads("pool-teammate");
    expect(kais.seen).not.toContain("devices");
    expect(kais.seen).not.toContain(`get:${w.mia}`); // only the person who shared this account
  });
});

describe("the row a machine's report writes", () => {
  test("a heartbeat writes it, leaves it alone while the copies stay the same, and removes it with the last copy", async () => {
    const w = await world();
    const token = "max-mac-beat";
    await w.t.run(async (c: any) => c.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 }));
    const beat = (profiles: P[], percent: number) => w.t.mutation((api as any).users.daemonHeartbeat, {
      api_token: token, version: "1.0.0", platform: "darwin", pid: 1, device_id: "mac",
      cc_accounts: { active_email: "max@example.dev", profiles: profiles.map((p) => ({ email: "max@example.dev", ...p, usage: { fetched_at: percent, session: { percent } } })) },
    });
    await beat([{ name: "own" }], 1);
    expect(await w.rows()).toEqual([]);
    const copies = [{ name: "own" }, { name: "pool-teammate", email: MIA, pool_share_id: w.mias }];
    await beat(copies, 2);
    const [row] = await w.rows();
    expect(row).toMatchObject({ user_id: w.max, device_id: "mac", names: [{ name: "pool-teammate", share_id: w.mias }] });
    expect(JSON.stringify(row)).not.toContain(MIA);
    await beat([...copies].reverse(), 3);
    expect(await w.rows()).toEqual([row]);
    await beat([{ name: "own" }], 4);
    expect(await w.rows()).toEqual([]);
  });

  test("the same report writes nothing", async () => {
    const w = await world();
    const profiles = accounts([{ name: "pool-teammate", pool_share_id: w.mias }]);
    await w.t.run((c: any) => recordPoolNames(c, w.max as any, "mac", profiles, null));
    const writes = await w.t.run(async (c: any) => {
      let n = 0;
      const db = new Proxy(c.db, { get: (o: any, k: string) => ["insert", "patch", "delete", "replace"].includes(k) ? (...a: any[]) => { n++; return o[k](...a); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
      await recordPoolNames({ db }, w.max as any, "mac", profiles, profiles);
      return n;
    });
    expect(writes).toBe(0);
  });
});
