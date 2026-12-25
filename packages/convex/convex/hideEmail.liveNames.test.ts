// The live reads of a session (the inbox list, an open conversation) label a pooled account from device_account_names, a
// row the heartbeat writes only when a machine's copies change, and never from `devices`. The label is the one every
// other read makes from the machines themselves.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { livePoolMasks, ownerPinOverlay, poolMasks } from "./lib/poolLogins";
import { setDeviceAccountNames } from "./lib/deviceAccountNames";
import { readRangePage } from "./syncLog";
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
  // `beats: false` is a machine that reported before the table existed and has been offline since.
  const publish = (device_id: string, profiles: P[], beats = true) => w.t.run(async (c: any) => {
    const old = await c.db.query("devices").withIndex("by_user_device", (q: any) => q.eq("user_id", w.max).eq("device_id", device_id)).first();
    if (old) await c.db.patch(old._id, { cc_accounts: accounts(profiles) });
    else await c.db.insert("devices", { user_id: w.max, device_id, label: device_id, last_seen: 1, cc_accounts: accounts(profiles) });
    if (beats) await setDeviceAccountNames(c, w.max as any, device_id, { cc_accounts: accounts(profiles) });
  });
  const rows = () => w.t.run((c: any) => c.db.query("device_account_names").collect());
  const both = (name: string, device?: string) => w.t.run(async (c: any) => [(await livePoolMasks(c, w.max as any, w.max as any, [name])).account(name, device), (await poolMasks(c, w.max as any)).account(name, device)]);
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
    expect(mine.seen).toEqual(["device_account_names", `get:${w.mine}`]);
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
    const copies = [{ name: "own" }, { name: "pool-teammate", email: MIA, pool_share_id: w.mias }];
    await beat(copies, 2);
    const [row] = await w.rows();
    expect(row.profiles).toEqual([{ name: "own", email: "max@example.dev" }, { name: "pool-teammate", email: MIA, pool_share_id: w.mias }]);
    await beat([...copies].reverse(), 3);
    expect(await w.rows()).toEqual([row]);
    await beat([{ name: "own" }], 4);
    expect((await w.rows()).map((r: any) => r.profiles.map((p: any) => p.name))).toEqual([["own"]]);
    await beat([], 5);
    expect(await w.rows()).toEqual([]);
  });

  test("the same report writes nothing", async () => {
    const w = await world();
    const report = { cc_accounts: accounts([{ name: "pool-teammate", pool_share_id: w.mias }]) };
    const set = (d: any) => w.t.run((c: any) => setDeviceAccountNames(c, w.max as any, "mac", d));
    expect([await set(report), await set(report), await set(null), await set(null)]).toEqual(["added", "same", "removed", "same"]);
  });
});

describe("a machine that reported before the table and has been offline since", () => {
  const convOn = (w: any, cc_account: string, owner_device_id: string, extra: any = {}) => w.t.run((c: any) => c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: `s-${cc_account}-${owner_device_id}`, started_at: 1, updated_at: Date.now(), message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", cc_account, owner_device_id, ...extra }));
  const open = (w: any, id: any) => w.as(w.max).query((api as any).conversations.getConversationWithMeta, { conversation_id: id });

  test("nobody hides: a session on the person's own pooled account keeps its name, before any backfill", async () => {
    const w = await world();
    await w.t.run(async (c: any) => {
      for (const id of [w.mia, w.kai]) await c.db.patch(id, { hide_email: undefined });
      await c.db.patch(w.mine as any, { team_id: undefined }); // a personal share, as every setup-token account gets
    });
    await w.publish("mac", [{ name: "pool-max.second", email: "max.second@example.dev", pool_share_id: w.mine }], false);
    const id = await convOn(w, "pool-max.second", "mac");
    expect((await open(w, id)).cc_account).toBe("pool-max.second");
    const list: any = await w.as(w.max).query((api as any).conversations.listInboxSessions, { include_liveness: false });
    expect(list.sessions.find((s: any) => s._id === id).cc_account).toBe("pool-max.second");
    expect((await w.both("pool-max.second-2", "mac"))[0]).toBe("pool-max.second-2");
  });

  test("the backfill gives it its row, changes nothing in a dry run, and nothing the second time", async () => {
    const w = await world();
    await w.publish("mac", [{ name: "pool-teammate", email: "kai.lund@example.dev", pool_share_id: w.kais }], false);
    const id = await convOn(w, "pool-teammate", "mac");
    const backfill = (args: any) => w.t.mutation((internal as any).deviceAccountNamesBackfill.run, args);
    expect(await backfill({})).toMatchObject({ dryRun: true, machines: 1, added: 1 });
    expect(await w.rows()).toEqual([]);
    expect(await backfill({ dryRun: false })).toMatchObject({ added: 1, same: 0, done: true });
    expect(await backfill({ dryRun: false })).toMatchObject({ added: 0, changed: 0, same: 1 });
    const [live, full] = await w.both("pool-teammate", "mac");
    expect(live).toBe(full);
    expect((await open(w, id)).cc_account).toBe(full);
    // A machine left behind by a deleted account gives nothing.
    await w.t.run(async (c: any) => {
      const gone = await c.db.insert("users", { email: "gone@example.dev" });
      await c.db.insert("devices", { user_id: gone, device_id: "old", label: "old", last_seen: 1, cc_accounts: accounts([{ name: "own", email: "gone@example.dev" }]) });
      await c.db.delete(gone);
    });
    expect(await backfill({ dryRun: false })).toMatchObject({ added: 0, same: 1, no_person: 1 });
    expect((await w.rows()).length).toBe(1);
  });

  test("one copy name on two machines for two people: the list, the conversation, its pin and the sync log agree", async () => {
    const w = await world();
    await w.publish("mac", [{ name: "pool-teammate", email: MIA, pool_share_id: w.mias }]);
    await w.publish("box", [{ name: "pool-teammate", email: "kai.lund@example.dev", pool_share_id: w.kais }]);
    const owner = `user:${w.max}`;
    const labels: string[] = [];
    for (const [i, device] of ["mac", "box"].entries()) {
      const pin = { family: "fable", profile: "pool-teammate", at: 1, tried: [{ profile: "pool-teammate", at: 1 }] };
      const id = await convOn(w, "pool-teammate", device, { cc_account_model_pin: pin });
      await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: owner, position: i + 1, entity_type: "conversations", entity_id: String(id), op: "upsert", ts: 1, patch: { cc_account: "pool-teammate", cc_account_model_pin: pin }, access_owner: String(w.max), access_key: owner }));
      const page: any = await w.t.run((c: any) => readRangePage(c.db, owner as any, i, 1, { userId: String(w.max), heldKeys: new Set([owner]) }, { cargo: true }));
      const conv: any = await open(w, id);
      const list: any = await w.as(w.max).query((api as any).conversations.listInboxSessions, { include_liveness: false });
      const patch = page.actions[0].patch;
      const said = [conv.cc_account, conv.cc_account_model_pin.profile, conv.cc_account_model_pin.tried[0].profile, patch.cc_account, patch.cc_account_model_pin.profile, patch.cc_account_model_pin.tried[0].profile, list.sessions.find((s: any) => s._id === id).cc_account];
      expect(new Set(said).size).toBe(1);
      labels.push(said[0]);
    }
    expect(labels[0]).not.toBe(labels[1]);
  });

  test("the person's own account shared by a teammate who hides it, and their own share taken back, read as settings name them", async () => {
    const w = await world();
    await w.publish("mac", [{ name: "work", email: "kai.lund@example.dev" }, { name: "pool-kai.lund", email: "kai.lund@example.dev", pool_share_id: w.kais }, { name: "second", email: "max.second@example.dev" }, { name: "pool-max.second", email: "max.second@example.dev", pool_share_id: w.mine }]);
    await w.t.run((c: any) => c.db.delete(w.mine as any));
    for (const name of ["pool-kai.lund", "pool-max.second"]) expect(await w.both(name, "mac")).toEqual([name, name]);
  });
});

describe("a teammate or co-owner reads a session on somebody else's machine", () => {
  // What `reader` is told about one session, everywhere it is told: the list, the open conversation, its pin, the sync log, the folder read.
  const said = async (w: any, reader: any, id: any, position: number) => {
    const list: any = await w.as(reader).query((api as any).conversations.listInboxSessions, { include_liveness: false });
    const conv: any = await w.as(reader).query((api as any).conversations.getConversationWithMeta, { conversation_id: id });
    const info: any = await w.as(reader).query((api as any).conversations.getProjectInfo, { conversation_id: id });
    const key = `team:${w.team}`;
    const page: any = await w.t.run((c: any) => readRangePage(c.db, key as any, position - 1, 1, { userId: String(reader), heldKeys: new Set([key]) }, { cargo: true }));
    const patch = page.actions[0].patch;
    return { list: list.sessions.find((s: any) => s._id === id)?.cc_account, conv: conv.cc_account, pin: conv.cc_account_model_pin.profile, tried: conv.cc_account_model_pin.tried[0].profile, log: patch.cc_account, logPin: patch.cc_account_model_pin.profile, info: info.cc_account };
  };
  let n = 0;
  const session = (w: any, runner: any, coOwner: any, cc_account: string, device: string) => w.t.run(async (c: any) => {
    const position = ++n;
    const pin = { family: "fable", profile: cc_account, at: 1, tried: [{ profile: cc_account, at: 1 }] };
    const id = await c.db.insert("conversations", { user_id: runner, team_id: w.team, session_id: `co-${position}`, started_at: 1, updated_at: Date.now(), message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", cc_account, owner_device_id: device, cc_account_model_pin: pin, owner_user_id: coOwner });
    await c.db.insert("session_owners", { conversation_id: id, user_id: coOwner, added_by: runner, added_at: Date.now(), seen_at: Date.now() });
    await c.db.insert("sync_actions", { scope_key: `team:${w.team}`, position, entity_type: "conversations", entity_id: String(id), op: "upsert", ts: 1, patch: { cc_account, cc_account_model_pin: pin }, access_owner: String(runner), access_key: `team:${w.team}` });
    return { id, position };
  });
  const machine = (w: any, user: any, device: string, profiles: P[]) => w.t.run((c: any) => setDeviceAccountNames(c, user, device, { cc_accounts: accounts(profiles) }));
  const allSay = (o: any, label: any) => expect(o).toEqual(Object.fromEntries(Object.keys(o).map((k) => [k, label])));

  for (const reported of [true, false]) {
    test(`nobody hides: the person's own personal account keeps its name for a co-owner (${reported ? "its machine reported" : "no report yet"})`, async () => {
      const w = await world();
      const share = await w.t.run(async (c: any) => {
        for (const id of [w.mia, w.kai]) await c.db.patch(id, { hide_email: undefined });
        return c.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: "mia.second@example.dev", holder_device_id: "mia-mac", shared_at: 1 });
      });
      if (reported) await machine(w, w.mia, "mia-mac", [{ name: "pool-mia.second", email: "mia.second@example.dev", pool_share_id: String(share) }]);
      const s = await session(w, w.mia, w.max, "pool-mia.second", "mia-mac");
      allSay(await said(w, w.max, s.id, s.position), "pool-mia.second");
    });
  }

  test("two people hide, one copy name on two people's machines: both readers are told the account the session spends", async () => {
    const w = await world();
    await machine(w, w.ada, "ada-mac", [{ name: "pool-teammate", email: MIA, pool_share_id: w.mias }]);
    await machine(w, w.max, "max-mac", [{ name: "pool-teammate", email: "kai.lund@example.dev", pool_share_id: w.kais }]);
    const s = await session(w, w.ada, w.max, "pool-teammate", "ada-mac");
    const max = await said(w, w.max, s.id, s.position);
    const mias = (await w.t.run(async (c: any) => (await livePoolMasks(c, w.max as any, w.ada as any, ["pool-teammate"])).profileLabel(w.mias)))!;
    expect(mias).toMatch(/^pool-/);
    allSay(max, mias);
    const ada: any = await w.as(w.ada).query((api as any).conversations.getConversationWithMeta, { conversation_id: s.id });
    expect(ada.cc_account).toBe(mias);
    expect(JSON.stringify([max, ada.cc_account])).not.toMatch(/mia\.cole|kai|lund/i);
  });

  test("a login the runner also holds themselves stays hidden from the reader when its sharer hides it", async () => {
    const w = await world();
    await machine(w, w.ada, "ada-mac", [{ name: "work", email: MIA }, { name: "pool-mia.cole", email: MIA, pool_share_id: w.mias }]);
    const s = await session(w, w.ada, w.max, "pool-mia.cole", "ada-mac");
    const max = await said(w, w.max, s.id, s.position);
    expect(JSON.stringify(max)).not.toMatch(/mia\.cole/i);
    allSay(max, max.conv);
    // Mia reads her own account by its name, on whoever's machine.
    const own: any = await w.t.run(async (c: any) => (await livePoolMasks(c, w.mia as any, w.ada as any, ["pool-mia.cole"])).account("pool-mia.cole", "ada-mac"));
    expect(own).toBe("pool-mia.cole");
  });

  test("a reader who is not on the team an account was shared with is not told whose it is, whether or not its sharer hides", async () => {
    for (const hide_email of [true, undefined]) {
      const w = await world();
      await w.t.run((c: any) => c.db.patch(w.mia, { hide_email, name: "Mia Cole" }));
      for (const reported of [false, true]) {
        if (reported) await machine(w, w.ada, "ada-mac", [{ name: "pool-mia.cole", email: MIA, pool_share_id: w.mias }]);
        const read = (viewer: any) => w.t.run(async (c: any) => (await livePoolMasks(c, viewer, w.ada as any, ["pool-mia.cole"])).account("pool-mia.cole", "ada-mac"));
        expect(await read(w.out)).toBe("pool-removed");
        if (!hide_email) expect(await read(w.max)).toBe("pool-mia.cole");
      }
    }
  });
});

// The web asks for 500 rows a page. Convex stops a call at 4,096 reads, and a reader whose page stops asks for it again forever.
describe("a full catch-up page of sessions on pooled accounts", () => {
  test("builds the labels once per person, whatever the rows name", async () => {
    const w = await world();
    const key = `team:${w.team}`;
    const ROWS = 500;
    const names = ["pool-max.second", "pool-teammate", "pool-gone", "pool-gone-too", "pool-mia.cole-2"];
    await w.t.run(async (c: any) => {
      for (let m = 0; m < 22; m++) await setDeviceAccountNames(c, w.max as any, `mac-${m}`, { cc_accounts: accounts([{ name: "pool-max.second", email: "max.second@example.dev", pool_share_id: w.mine }, { name: "pool-teammate", email: "kai.lund@example.dev", pool_share_id: w.kais }]) });
      for (let k = 0; k < 4; k++) await c.db.insert("team_memberships", { user_id: w.max, team_id: await c.db.insert("teams", { name: `T${k}`, created_at: 1 }), role: "member", joined_at: 1, visibility: "full" });
      for (let i = 0; i < ROWS; i++) {
        const id = await c.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: `page-${i}`, started_at: 1, updated_at: 1, message_count: 1, status: "active", agent_type: "claude_code", owner_device_id: "mac-1" });
        const cc_account = names[i % names.length];
        await c.db.insert("sync_actions", { scope_key: key, position: i + 1, entity_type: "conversations", entity_id: String(id), op: "upsert", ts: 1, patch: { cc_account, ...(i % 2 ? { owner_device_id: "mac-1" } : {}), cc_account_model_pin: { family: "fable", profile: cc_account, at: 1, tried: [{ profile: names[(i + 1) % names.length], at: 1 }] } }, access_owner: String(w.max), access_key: key });
      }
    });
    for (const reader of [w.max, w.ada]) {
      const { reads, tables, page } = await w.t.run(async (c: any) => {
        let reads = 0;
        const tables: Record<string, number> = {};
        const db = new Proxy(c.db, { get: (o: any, k: string) => k === "query" ? (t: string) => { reads++; tables[t] = (tables[t] ?? 0) + 1; return o.query(t); } : k === "get" ? (id: any) => { reads++; return o.get(id); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
        const page: any = await readRangePage(db, key as any, 0, ROWS, { userId: String(reader), heldKeys: new Set([key]) }, { cargo: true });
        return { reads, tables, page };
      });
      expect(page.actions.length).toBe(ROWS);
      expect(JSON.stringify(page.actions)).not.toMatch(/mia\.cole|kai\.lund/i);
      expect(page.actions[2].patch.cc_account).toBe("pool-removed");
      expect(tables.device_account_names).toBe(1);
      // One pending check a row, one session read for each row that does not name its machine, and a fixed few for the labels.
      expect(reads).toBeLessThan(ROWS + ROWS / 2 + 40);
    }
  });
});
