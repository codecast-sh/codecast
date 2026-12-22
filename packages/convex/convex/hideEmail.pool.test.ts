// #602 round 4: a pooled account is signed in under a login. When the login is the account address of the person who
// shared it and that person hides it, the pool lists, a team machine's pooled accounts and the profile name a copy takes
// name the person. So does every other login of theirs that is an address (a work address, a `+` alias): the label is
// enough to pick it, and any of them names a person. Only a login that is no address stays.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { shareTail } from "./lib/poolLogins";

const WORK = "shared.work@example.dev";
const ALIAS = "mia.cole+claude@example.dev";
const SEAT = "workseat";

async function poolWorld(hide: boolean) {
  const w = await hideWorld(hide);
  const ids = await w.t.run(async (ctx) => {
    const mine = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 } as any);
    const work = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: WORK, holder_device_id: "mia-mac", team_id: w.team, shared_at: 2 } as any);
    const alias = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: ALIAS, holder_device_id: "mia-mac", team_id: w.team, shared_at: 3 } as any);
    const seat = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: SEAT, holder_device_id: "mia-mac", team_id: w.team, shared_at: 4 } as any);
    const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 } as any);
    await ctx.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 } as any);
    const usage = { fetched_at: Date.now(), session: { percent: 10, resets_at: Date.now() + 3_600_000 } };
    const device = {
      user_id: w.max, device_id: "max-box", last_seen: Date.now(), provider_key_pubkey: "pk",
      cc_accounts: { active_email: MIA, profiles: [
        { name: "pool-a", email: MIA, pool_share_id: String(mine), token: { expires_at: Date.now() + 1e9 }, usage },
        { name: "pool-b", email: WORK, pool_share_id: String(work), token: { expires_at: Date.now() + 1e9 }, usage },
        { name: "pool-c", email: ALIAS, pool_share_id: String(alias), token: { expires_at: Date.now() + 1e9 }, usage },
        { name: "pool-d", email: SEAT, pool_share_id: String(seat), token: { expires_at: Date.now() + 1e9 }, usage },
      ] },
    };
    await ctx.db.insert("devices", device as any);
    // Mia's own machine holds the account under the profile name a machine derives from the address: the part before the @.
    await ctx.db.insert("devices", { user_id: w.mia, device_id: "mia-mac", last_seen: Date.now(), cc_accounts: { active_email: MIA, profiles: [{ name: "mia.cole", email: MIA, token: { expires_at: Date.now() + 1e9 }, usage }] } } as any);
    for (const share of [mine, work, alias, seat]) {
      await ctx.db.insert("account_pool_copies", { share_id: share, user_id: w.max, device_id: "max-box", sealed: { provider: "claude", epk: "e", iv: "i", ct: "c" }, token_stored_at: Date.now(), pubkey: "pk", sealed_at: 1 } as any);
    }
    return { mine, work, alias, seat };
  });
  return { ...w, ...ids };
}

for (const hide of [false, true]) {
  describe(`a pooled login, Mia ${hide ? "hides" : "shows"} her address`, () => {
    test("the pool list names her instead of every login of hers that is an address, and keeps a login that is no address", async () => {
      const w = await poolWorld(hide);
      const rows = (await w.as(w.max).query(api.accountPool.listPool, {})) as any[];
      const mia = rows.find((r) => String(r._id) === String(w.mine));
      const [work, alias, seat] = [w.work, w.alias, w.seat].map((id) => rows.find((r) => String(r._id) === String(id)));
      const label = (id: unknown) => `Teammate (${shareTail(String(id))})`;
      expect(mia.email).toBe(hide ? label(w.mine) : MIA);
      expect(work.email).toBe(hide ? label(w.work) : WORK);
      expect(alias.email).toBe(hide ? label(w.alias) : ALIAS);
      expect(seat.email).toBe(SEAT);
      if (hide) expect(JSON.stringify(rows.filter((r) => String(r._id) !== String(w.seat)).map((r) => [r.email, r.share_key, r.profile_name]))).not.toMatch(/mia\.cole|shared\.work/);
      // the sharer reads her own login either way
      const own = (await w.as(w.mia).query(api.accountPool.listPool, {})) as any[];
      expect(own.find((r) => String(r._id) === String(w.mine)).email).toBe(MIA);
    });

    test("the profile name a copy takes is built from her name, not the part before the @", async () => {
      const w = await poolWorld(hide);
      const answer = (await w.as(w.max).query(api.accountPool.poolForDevice, { device_id: "max-box" })) as any;
      const mia = answer.copies.find((c: any) => String(c.share_id) === String(w.mine));
      expect(mia.name).toBe(hide ? "pool-teammate" : "pool-mia.cole");
      expect(answer.copies.find((c: any) => String(c.share_id) === String(w.work)).name).toBe(hide ? "pool-teammate" : "pool-shared.work");
      expect(answer.copies.find((c: any) => String(c.share_id) === String(w.seat)).name).toBe("pool-workseat");
    });

    test("the device keeps who shared a copy as their name, and as nothing but a neutral word when they have none", async () => {
      const w = await poolWorld(hide);
      const who = async () => ((await w.as(w.max).query(api.accountPool.poolForDevice, { device_id: "max-box" })) as any).copies.find((c: any) => String(c.share_id) === String(w.mine)).contributor_name;
      expect(await who()).toBe(hide ? "Teammate" : MIA); // no name yet
      await w.t.run(async (ctx) => ctx.db.patch(w.mia, { name: "Mia" } as any));
      expect(await who()).toBe("Mia");
      await w.t.run(async (ctx) => ctx.db.patch(w.mia, { name: undefined } as any));
      expect(await who()).toBe(hide ? "Teammate" : MIA);
    });

    test("a team machine lists the member's pooled accounts with the same rule", async () => {
      const w = await poolWorld(hide);
      const hosts = (await w.as(w.max).query(api.teamHosts.list, {})) as any[];
      const me = hosts[0].members.find((m: any) => String(m.user_id) === String(w.max));
      const label = (id: unknown) => `Teammate (${shareTail(String(id))})`;
      expect(me.pool_accounts).toEqual((hide ? [label(w.mine), label(w.work), label(w.alias), SEAT] : [MIA, WORK, ALIAS, SEAT]).sort());
    });
  });
}
