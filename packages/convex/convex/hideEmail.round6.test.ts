// #602 round 6. A daemon's answer is rewritten only when a command that acts on accounts wrote it, and only for what is
// known to be masked; a login the reader holds themselves is theirs in every state; a flow, a decision and a pool row
// read the same way.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { DAEMON_COMMANDS } from "@codecast/shared/contracts";
import { api } from "./_generated/api";
import { ACCOUNT_COMMANDS } from "./daemonCommandUtils";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { poolMasks, REMOVED_PROFILE, REMOVED_SHARE, shareTail } from "./lib/poolLogins";

setDefaultTimeout(60_000);
const MAXE = "max.viewer@example.dev";
const LEAK = /mia\.cole|mia\.colework/i;
const now = Date.now();
const FILE = `Owner: ${MAXE}\nclone git@github.com:acme/repo.git\nuse pool-size 4, ask bob@example.com\n`;

// Every kind of command a daemon takes, in one list or the other: a new kind fails here until it is placed.
const PLAIN = [
  "status", "restart", "force_update", "version", "start_session", "escape", "resume_session", "kill_session", "send_keys", "set_permission_mode", "rewind",
  "config_list", "config_read", "config_write", "config_create", "config_delete", "run_workflow", "reinstall", "move_to_device", "rehearse_moves", "cloud_spawn",
  "cloud_browser_sync", "cloud_live_sync", "cloud_host_action", "fork_session", "merge_back", "run_cast", "mcp_login", "desktop_update", "apply_snippet",
  "release_session", "drop_start", "set_provider_key", "org_template_bind", "cloud_agent_login", "cloud_agent_action", "get_terminal_endpoint", "stream_pane", "stream_browser",
  "hibernate_session", "retire_on_live", "migrate_sessions", "quiesce_session", "switch_claude_backend", "line_profile_edit", "rewind_files", "line_graph_edit",
  "line_try", "line_trial_reask", "run_reask", "line_deploy", "line_fixloop", "agent_tool_setup", "vault_capture_signin", "vault_check_signin", "team_host_member",
  "cap_publish", "export_folder", "export_session",
  "peer_browser_link", "peer_browser_exec", "browse_folders",
];

/** Mia hides her address and shared her login; Max holds a copy of it on `max-box` (and, with `two`, another on `max-box2`). */
async function world(o: { hide?: boolean; share?: "alive" | "gone"; copy?: boolean; own?: boolean; two?: boolean } = {}) {
  const w = await hideWorld(o.hide !== false);
  const ids = await w.t.run(async (ctx: any) => {
    const share = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
    const token = { expires_at: now + 1e9 };
    const copy = (name: string) => ({ name, email: MIA, pool_share_id: String(share), token });
    const profiles = (name: string) => [...(o.own === false ? [] : [{ name: "own", email: MAXE, token }]), ...(o.copy === false ? [] : [copy(name)])];
    await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "box", last_seen: now, provider_key_pubkey: "pk", cc_accounts: { active_email: MAXE, profiles: profiles("pool-mia.cole") } } as any);
    if (o.two) await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box2", label: "box2", last_seen: now, provider_key_pubkey: "pk", cc_accounts: { active_email: MAXE, profiles: profiles("pool-mia.cole-2") } } as any);
    if (o.share === "gone") await ctx.db.delete(share);
    return { share };
  });
  return { ...w, ...ids };
}
const prof = (id: unknown) => `pool-teammate-${shareTail(String(id))}`;
const read = <T>(w: any, f: (m: Awaited<ReturnType<typeof poolMasks>>) => T): Promise<T> => w.t.run(async (c: any) => f(await poolMasks(c, w.max)));
const answer = (w: any, over: object) => w.t.run((c: any) => c.db.insert("daemon_commands", { user_id: w.max, command: "switch_account", args: "{}", created_at: now, executed_at: now, ...over } as any));
const answerOf = (w: any, id: any) => w.as(w.max).query(api.users.getCommandResult, { command_id: id });

describe("which commands answer about accounts", () => {
  test("every kind of command is placed", () => {
    expect([...DAEMON_COMMANDS].filter((c) => !PLAIN.includes(c) && !ACCOUNT_COMMANDS.has(c))).toEqual([]);
    expect(PLAIN.filter((c) => ACCOUNT_COMMANDS.has(c) || !(DAEMON_COMMANDS as readonly string[]).includes(c))).toEqual([]);
  });
  test("a command that is not about accounts is answered byte for byte, hider or pool or not", async () => {
    for (const o of [{ hide: false }, { share: "gone" as const, copy: false }]) {
      const w = await world(o);
      for (const command of ["config_read", "run_cast", "resume_session", "kill_session"]) {
        const id = await answer(w, { command, result: JSON.stringify({ content: FILE }), error: `${FILE} pool-mia.cole ${MIA}` });
        const got: any = await answerOf(w, id);
        expect(got.result).toBe(JSON.stringify({ content: FILE }));
        expect(got.error).toBe(`${FILE} pool-mia.cole ${MIA}`);
      }
    }
  });
  test("an account command's answer replaces what is known to be masked and an address that stands alone is left", async () => {
    const w = await world({ hide: false });
    const id = await answer(w, { result: JSON.stringify({ ok: true, from: "git@github.com:acme/repo.git", to: MAXE }), error: undefined });
    expect((await answerOf(w, id)).result).toBe(JSON.stringify({ ok: true, from: "git@github.com:acme/repo.git", to: MAXE }));
    const shared = await world();
    const text = await answerOf(shared, await answer(shared, { error: `could not use pool-mia.cole (${MIA}) or ${MAXE}` }));
    expect(text.error).toBe(`could not use ${prof(shared.share)} (${`Teammate (${shareTail(String(shared.share))})`}) or ${MAXE}`);
  });
  test("a copy that stands for nothing any more is removed, and an address named beside it that is not the reader's own", async () => {
    const w = await world({ share: "gone", copy: false });
    const got = await answerOf(w, await answer(w, { error: `could not use pool-mia.cole (${MIA}), signed in as ${MAXE}` }));
    expect(got.error).toBe(`could not use ${REMOVED_PROFILE} (${REMOVED_SHARE}), signed in as ${MAXE}`);
    const alone = await answerOf(w, await answer(w, { error: `signed in as ${MIA}` }));
    expect(alone.error).toBe(`signed in as ${MIA}`);
  });
});

describe("a login the reader holds themselves", () => {
  test("their own share taken back, its copy left on another machine, reads as their login on both", async () => {
    const w = await hideWorld(false);
    await w.t.run(async (c: any) => {
      const share = await c.db.insert("account_shares", { user_id: w.max, provider: "claude", email: MAXE, holder_device_id: "mac", team_id: w.team, shared_at: 1 });
      const token = { expires_at: now + 1e9 };
      await c.db.insert("devices", { user_id: w.max, device_id: "mac", last_seen: now, cc_accounts: { active_email: MAXE, profiles: [{ name: "max.viewer", email: MAXE, token }] } } as any);
      await c.db.insert("devices", { user_id: w.max, device_id: "box", last_seen: now, cc_accounts: { active_email: MAXE, profiles: [{ name: "pool-max.viewer", email: MAXE, pool_share_id: String(share), token }] } } as any);
      await c.db.delete(share);
    });
    const out = await read(w, (m) => [m.account("pool-max.viewer"), m.text(`switch:pool-max.viewer ${MAXE}`), m.decision({ target_name: "pool-max.viewer", target_email: MAXE, from_email: MAXE }), m.email(MAXE)]);
    expect(out).toEqual(["pool-max.viewer", `switch:pool-max.viewer ${MAXE}`, { target_name: "pool-max.viewer", target_email: MAXE, from_email: MAXE }, MAXE]);
  });
  test("a login the sharer hides and the reader also holds is the reader's own", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (c: any) => {
      await c.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: "shop@example.com", holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
      await c.db.insert("devices", { user_id: w.max, device_id: "mac", last_seen: now, cc_accounts: { active_email: "shop@example.com", profiles: [{ name: "shop", email: "shop@example.com", token: { expires_at: now + 1e9 } }] } } as any);
    });
    const r: any = await w.as(w.max).query(api.accountSwitch.listAccountProfiles, {});
    expect(r.devices[0].active_email).toBe("shop@example.com");
    expect(r.devices[0].profiles.map((p: any) => [p.name, p.email])).toEqual([["shop", "shop@example.com"]]);
  });
  test("their account's addresses are theirs in an answer that names a removed copy", async () => {
    const w = await world({ share: "gone", copy: false });
    await w.t.run((c: any) => c.db.patch(w.max, { alternate_emails: ["max.alt@example.dev"] }));
    const text = await read(w, (m) => m.text(`pool-mia.cole ${MAXE} max.alt@example.dev ${MIA}`));
    expect(text).toBe(`${REMOVED_PROFILE} ${MAXE} max.alt@example.dev ${REMOVED_SHARE}`);
  });
});

describe("a decision and a flow", () => {
  test("a login goes with its name: removed when the name is, the reader's own otherwise, and from_email only when known", async () => {
    const gone = await world({ share: "gone", copy: false });
    expect(await read(gone, (m) => m.decision({ target_name: "pool-mia.cole", target_email: MIA, from_email: MIA }))).toEqual({ target_name: REMOVED_PROFILE, target_email: REMOVED_SHARE, from_email: MIA });
    expect(await read(gone, (m) => m.decision({ target_name: "own", target_email: MAXE, from_email: MAXE }))).toEqual({ target_name: "own", target_email: MAXE, from_email: MAXE });
    const alive = await world();
    const d: any = await read(alive, (m) => m.decision({ target_name: "pool-mia.cole", target_email: MIA, from_email: MIA }));
    expect(d.from_email).toBe(`Teammate (${shareTail(String(alive.share))})`);
    expect(JSON.stringify(d)).not.toMatch(LEAK);
  });
  test("a sign-in url loses its login hint and nothing else, a reason cut inside the login loses the stub", async () => {
    const w = await world();
    const url = "https://claude.example/oauth/authorize?code=true&login_hint=mia.cole%40example.dev&state=a%20b+c#frag";
    const flow = await read(w, (m) => m.flow({ email: MIA, profile: "pool-mia.cole", url, reason: `signed in as ${MIA}`.slice(0, 29) }, "max-box"));
    expect(flow.url).toBe("https://claude.example/oauth/authorize?code=true&state=a%20b+c#frag");
    expect(flow.reason).toBe(`signed in as ${REMOVED_SHARE}`);
    expect(JSON.stringify(flow)).not.toMatch(LEAK);
    const own = await read(w, (m) => m.flow({ email: MAXE, profile: "own", url }, "max-box"));
    expect(own.url).toBe(url);
    const first = await read(w, (m) => m.flow({ email: MIA, url: "https://x.example/a?login_hint=mia.cole%40example.dev&b=1" }));
    expect(first.url).toBe("https://x.example/a?b=1");
  });
  test("a flow that is already pending for a copy that is gone reads as removed, in the answer and in the list", async () => {
    const w = await world({ share: "gone", copy: false });
    await w.t.run(async (c: any) => {
      const dev = await c.db.query("devices").filter((q: any) => q.eq(q.field("device_id"), "max-box")).first();
      await c.db.patch(dev._id, { cc_login_flow: { status: "pending", email: MIA, profile: "pool-mia.cole", started_at: Date.now() }, cc_mint_flow: { status: "pending", email: MIA, profile: "pool-mia.cole", started_at: Date.now() } });
    });
    const login: any = await w.as(w.max).mutation(api.accountSwitch.requestLoginFlow, { device_id: "max-box" });
    expect(login).toMatchObject({ already_pending: true, email: REMOVED_SHARE });
    const list: any = await w.as(w.max).query(api.accountSwitch.listAccountProfiles, {});
    expect(list.devices[0].login_flow).toMatchObject({ email: REMOVED_SHARE, profile: REMOVED_PROFILE });
    expect(list.devices[0].mint_flow).toMatchObject({ email: REMOVED_SHARE });
    expect(JSON.stringify(list)).not.toMatch(LEAK);
  });
});

describe("the pool", () => {
  test("a hider's profile reads as its label, whatever the profile is called", async () => {
    for (const [login, name] of [["mcole.private@example.com", "mcole.private"], ["mia.cole+work@example.dev", "mia.colework"], [MIA, "mia.cole"]]) {
      const w = await hideWorld(true);
      const share = await w.t.run(async (c: any) => {
        const id = await c.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: login, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 });
        await c.db.insert("devices", { user_id: w.mia, device_id: "mia-mac", last_seen: now, cc_accounts: { active_email: login, profiles: [{ name, email: login, token: { expires_at: now + 1e9 } }] } } as any);
        return id;
      });
      const row: any = (await w.as(w.max).query(api.accountPool.listPool, {}) as any[])[0];
      expect(row.profile_name).toBe(prof(share));
      expect(JSON.stringify(row)).not.toMatch(/mcole|mia\.cole/i);
    }
  });
  test("one label stands for a different real name on each machine, and a request carries the machine", async () => {
    const w = await world({ two: true });
    for (const [device, real] of [["max-box", "pool-mia.cole"], ["max-box2", "pool-mia.cole-2"]]) {
      const res: any = await w.as(w.max).mutation(api.accountSwitch.requestAccountSwitch, { profile: prof(w.share), device_id: device, continue_blocked: false });
      const cmd: any = await w.t.run((c: any) => c.db.get(res.command_ids[0]));
      expect(JSON.parse(cmd.args).profile).toBe(real);
    }
  });
});

describe("the account a session runs on", () => {
  const session = (w: any, owner: any, over: object = {}) => w.t.run((c: any) => c.db.insert("conversations", { user_id: owner, team_id: w.team, session_id: "s1", short_id: "s1", started_at: 1, updated_at: now, message_count: 1, is_private: false, team_visibility: "full", status: "active", agent_type: "claude_code", workspace: `team:${w.team}`, cc_account: "work", codex_account: "codex@example.dev", ...over } as any));
  test("the owner's row and a teammate's carry it when the owner hides nothing, and a hider's row carries it to nobody else", async () => {
    const { stampInboxViewerFields } = await import("./conversations");
    const w = await hideWorld(true);
    const [mineAndMax, hiders] = [await session(w, w.max), await session(w, w.mia, { session_id: "s2", short_id: "s2" })];
    const stamp = (conv: any, viewer: any) => w.t.run(async (c: any) => {
      const row: any = {};
      const doc = await c.db.get(conv);
      await stampInboxViewerFields(row, doc, viewer, null, Object.assign(async (id: any) => c.db.get(id), { ctx: c }) as any);
      return row;
    });
    expect(await stamp(mineAndMax, w.max)).toMatchObject({ cc_account: "work", codex_account: "codex@example.dev" });
    expect(await stamp(mineAndMax, w.ada)).toMatchObject({ cc_account: "work", codex_account: "codex@example.dev" });
    const hid = await stamp(hiders, w.ada);
    expect(hid).not.toHaveProperty("cc_account");
    expect(hid).not.toHaveProperty("codex_account");
    expect(await stamp(hiders, w.mia)).toMatchObject({ cc_account: "work" });
  });
  test("a pooled copy a non-hider is pinned to reads to a teammate as that teammate may read it", async () => {
    const { stampInboxViewerFields } = await import("./conversations");
    const w = await world();
    const conv = await session(w, w.max, { cc_account: "pool-mia.cole" });
    const as = (viewer: any) => w.t.run(async (c: any) => {
      const r: any = {};
      await stampInboxViewerFields(r, await c.db.get(conv), viewer, null, Object.assign(async (id: any) => c.db.get(id), { ctx: c }) as any);
      return r.cc_account;
    });
    expect(await as(w.ada)).toBe(prof(w.share));
    expect(await as(w.out)).toBe(REMOVED_PROFILE);
  });
  test("the conversation reads and the sync log say what the inbox row says, through one question", async () => {
    const { readRangePage } = await import("./syncLog");
    const { readsSessionAccount } = await import("./lib/poolLogins");
    const w = await hideWorld(true);
    const [open, hid] = [await session(w, w.max), await session(w, w.mia, { session_id: "s2", short_id: "s2" })];
    const team = `team:${w.team}`;
    for (const [conv, owner] of [[open, w.max], [hid, w.mia]] as const) {
      await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: team, position: owner === w.max ? 1 : 2, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { cc_account: "work", codex_account: "codex@example.dev", claude_profile: "p" }, access_owner: String(owner), access_key: team } as any));
    }
    const log = async (viewer: any) => (await w.t.run((c: any) => readRangePage(c.db, team as any, 0, 10, { userId: String(viewer), heldKeys: new Set([team]) }, { cargo: true })) as any).actions.map((a: any) => a.patch);
    const [seenOpen, seenHid] = await log(w.ada);
    expect(seenOpen).toMatchObject({ cc_account: "work", codex_account: "codex@example.dev" });
    expect(seenOpen).not.toHaveProperty("claude_profile");
    expect(seenHid).not.toHaveProperty("cc_account");
    expect(seenHid).not.toHaveProperty("codex_account");
    expect((await log(w.mia))[1]).toMatchObject({ cc_account: "work", claude_profile: "p" });
    for (const name of ["getConversation", "getConversationWithMeta"] as const) {
      expect(((await w.as(w.ada).query((api as any).conversations[name], { conversation_id: open })) as any).cc_account).toBe("work");
      expect(((await w.as(w.ada).query((api as any).conversations[name], { conversation_id: hid })) as any)?.cc_account).toBeUndefined();
      expect(((await w.as(w.mia).query((api as any).conversations[name], { conversation_id: hid })) as any).cc_account).toBe("work");
    }
    expect([readsSessionAccount("a", "a", null), readsSessionAccount("b", "a", {}), readsSessionAccount("b", "a", { hide_email: true }), readsSessionAccount("b", "a", null), readsSessionAccount("b", "a", undefined), readsSessionAccount(null, "a", {})]).toEqual([true, true, false, false, false, false]);
  });
  test("a page of the log reads each other owner once, and its owner's own page reads none", async () => {
    const { readRangePage } = await import("./syncLog");
    const w = await hideWorld(true);
    const team = `team:${w.team}`;
    const ids = [await session(w, w.max), await session(w, w.max, { session_id: "s2", short_id: "s2" }), await session(w, w.mia, { session_id: "s3", short_id: "s3" })];
    await w.t.run(async (c: any) => { for (const [i, id] of ids.entries()) await c.db.insert("sync_actions", { scope_key: team, position: i + 1, entity_type: "conversations", entity_id: String(id), op: "upsert", ts: 1, patch: { cc_account: "work" }, access_owner: String(i < 2 ? w.max : w.mia), access_key: team } as any); });
    const gets = (viewer: any) => w.t.run(async (c: any) => {
      let n = 0;
      const db = new Proxy(c.db, { get: (o: any, k: string) => k === "get" ? (...a: any[]) => { n++; return o.get(...a); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
      await readRangePage(db, team as any, 0, 10, { userId: String(viewer), heldKeys: new Set([team]) }, { cargo: true });
      return n;
    });
    expect(await gets(w.ada)).toBe(2);
    expect(await gets(w.max)).toBe(1);
  });
  test("a pooled copy a teammate reads over a non-hider's session reads as that teammate may read it, in the log too", async () => {
    const { readRangePage } = await import("./syncLog");
    const w = await world();
    const team = `team:${w.team}`;
    const conv = await session(w, w.max, { cc_account: "pool-mia.cole" });
    await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: team, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { cc_account: "pool-mia.cole" }, access_owner: String(w.max), access_key: team } as any));
    const page: any = await w.t.run((c: any) => readRangePage(c.db, team as any, 0, 10, { userId: String(w.ada), heldKeys: new Set([team]) }, { cargo: true }));
    expect(page.actions[0].patch.cc_account).toBe(prof(w.share));
    expect(JSON.stringify(page)).not.toMatch(LEAK);
  });
  test("a person who turns hiding on drops the field from every later read and from the log, old and new rows alike (a client that already holds the row keeps it until it rebuilds the row: a listed limit)", async () => {
    const { readRangePage } = await import("./syncLog");
    const w = await hideWorld(false);
    const team = `team:${w.team}`;
    const conv = await session(w, w.mia);
    const act = (position: number, patch: object, unset?: string[]) => w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: team, position, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch, ...(unset ? { unset } : {}), access_owner: String(w.mia), access_key: team } as any));
    await act(1, { cc_account: "work" });
    const read = async () => (await w.t.run((c: any) => readRangePage(c.db, team as any, 0, 10, { userId: String(w.ada), heldKeys: new Set([team]) }, { cargo: true })) as any).actions;
    expect((await read())[0].patch).toMatchObject({ cc_account: "work" });
    expect(((await w.as(w.ada).query((api as any).conversations.getConversation, { conversation_id: conv })) as any).cc_account).toBe("work");
    await w.t.run((c: any) => c.db.patch(w.mia, { hide_email: true }));
    await act(2, { message_count: 2 }, ["cc_account"]);
    const after = await read();
    expect(after[0].patch).not.toHaveProperty("cc_account");
    expect(after[1].unset ?? []).not.toContain("cc_account");
    expect(((await w.as(w.ada).query((api as any).conversations.getConversation, { conversation_id: conv })) as any)?.cc_account).toBeUndefined();
  });
  test("a session whose person is gone reads its account to nobody else, in all four readers and in the log's default", async () => {
    const { readRangePage, projectAction } = await import("./syncLog");
    const { stampInboxViewerFields } = await import("./conversations");
    const w = await hideWorld(false);
    const conv = await session(w, w.max);
    const team = `team:${w.team}`;
    await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: team, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { cc_account: "work", message_count: 2 }, access_owner: String(w.max), access_key: team } as any));
    expect(((await w.as(w.ada).query((api as any).conversations.getConversation, { conversation_id: conv })) as any).cc_account).toBe("work");
    await w.t.run((c: any) => c.db.delete(w.max));
    const read = (name: string) => w.as(w.ada).query((api as any).conversations[name], { conversation_id: conv });
    for (const name of ["getConversation", "getConversationWithMeta"]) expect((await read(name) as any)?.cc_account).toBeUndefined();
    expect((await read("getProjectInfo") as any)?.cc_account).toBeUndefined();
    const row: any = await w.t.run(async (c: any) => {
      const r: any = {};
      await stampInboxViewerFields(r, await c.db.get(conv), w.ada, null, Object.assign(async (id: any) => c.db.get(id), { ctx: c }) as any);
      return r;
    });
    expect(row).not.toHaveProperty("cc_account");
    const page: any = await w.t.run((c: any) => readRangePage(c.db, team as any, 0, 10, { userId: String(w.ada), heldKeys: new Set([team]) }, { cargo: true }));
    expect(page.actions[0].patch).toEqual({ message_count: 2 });
    const bare = projectAction({ position: 1, entity_type: "conversations", entity_id: "x", op: "upsert", ts: 1, patch: { cc_account: "work", message_count: 2 }, access_owner: String(w.max), access_key: team }, { userId: String(w.ada), heldKeys: new Set([team]) });
    expect(bare.patch).toEqual({ message_count: 2 });
  });
  test("the project info a resume reads names the account to the session's person, and to a teammate only while that person hides nothing", async () => {
    const w = await hideWorld(true);
    const [open, hid] = [await session(w, w.max), await session(w, w.mia, { session_id: "s2", short_id: "s2" })];
    const info = async (viewer: any, conv: any) => ((await w.as(viewer).query(api.conversations.getProjectInfo, { conversation_id: conv })) as any)?.cc_account;
    expect([await info(w.max, open), await info(w.ada, open), await info(w.mia, hid)]).toEqual(["work", "work", "work"]);
    expect(await info(w.ada, hid)).toBeUndefined();
  });
  test("the project info reads a pooled copy a teammate is pinned to as that teammate may read it", async () => {
    const w = await world();
    const conv = await session(w, w.max, { cc_account: "pool-mia.cole" });
    expect(((await w.as(w.ada).query(api.conversations.getProjectInfo, { conversation_id: conv })) as any).cc_account).toBe(prof(w.share));
    expect(((await w.as(w.max).query(api.conversations.getProjectInfo, { conversation_id: conv })) as any).cc_account).toBe("pool-mia.cole");
  });
  test("a page of the log reads no owner for rows that carry no account field", async () => {
    const { readRangePage } = await import("./syncLog");
    const w = await hideWorld(true);
    const team = `team:${w.team}`;
    const conv = await session(w, w.mia);
    await w.t.run((c: any) => c.db.insert("sync_actions", { scope_key: team, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { message_count: 2 }, access_owner: String(w.mia), access_key: team } as any));
    const gets = await w.t.run(async (c: any) => {
      let n = 0;
      const db = new Proxy(c.db, { get: (o: any, k: string) => k === "get" ? (...a: any[]) => { n++; return o.get(...a); } : typeof o[k] === "function" ? o[k].bind(o) : o[k] });
      await readRangePage(db, team as any, 0, 10, { userId: String(w.ada), heldKeys: new Set([team]) }, { cargo: true });
      return n;
    });
    expect(gets).toBe(0);
  });
  test("the overlay adds the fields for a teammate or co-owner of a non-hider, and has nothing to add to the owner's own row", async () => {
    const { ownerPinOverlay } = await import("./lib/poolLogins");
    const w = await hideWorld(true);
    const conv = { user_id: w.max, cc_account: "work", codex_account: "codex@example.dev", cc_account_model_pin: { family: "fable", profile: "work", at: 1 } };
    const of = (viewer: any, access: string, owner?: any) => w.t.run((c: any) => ownerPinOverlay(c, conv, viewer, access, owner));
    expect(await of(w.max, "owner")).toEqual({});
    expect(await of(w.ada, "team")).toEqual(conv.cc_account_model_pin ? { cc_account: "work", codex_account: "codex@example.dev", cc_account_model_pin: conv.cc_account_model_pin } : {});
    expect(await of(w.ada, "owner")).toMatchObject({ cc_account: "work" });
    expect(await of(w.ada, "team", { hide_email: true })).toEqual({});
    expect(await of(w.ada, "none")).toEqual({});
    expect(await of(w.ada, "shared")).toEqual({});
    expect(await of(null, "team")).toEqual({});
  });
  test("the fields stay on the owner-only list that sends a client to refetch the row", async () => {
    const { INBOX_OWNER_ROW_FIELDS } = await import("@codecast/shared/contracts");
    expect(INBOX_OWNER_ROW_FIELDS as readonly string[]).toEqual(expect.arrayContaining(["cc_account", "codex_account"]));
  });
});

describe("a person who hides nothing reads as on main", () => {
  const joined = async (hide: boolean) => {
    const { addTeamMember } = await import("./teams");
    const w = await hideWorld(hide);
    const nn = await w.t.run((c: any) => c.db.insert("users", { email: "new.person@example.dev", ...(hide ? { hide_email: true } : {}) }));
    await w.t.run(async (c: any) => addTeamMember(c, nn, await c.db.get(w.team), "invite", nn, { skipSeatCheck: true } as any));
    const jobs = await w.t.run((c: any) => c.db.system.query("_scheduled_functions").collect());
    return jobs.filter((j: any) => /recordTeamActivity/.test(j.name)).map((j: any) => j.args[0].title);
  };
  test("the activity title of a join names the address of a person who shows it, and the neutral word for one who hides it", async () => {
    expect(await joined(false)).toEqual(["new.person@example.dev joined Crew"]);
    expect(await joined(true)).toEqual(["Teammate joined Crew"]);
  });
  test("a session list names its author by the part of the address a person shows, and by the neutral word when they hide", async () => {
    const authors = async (hide: boolean) => {
      const w = await hideWorld(hide);
      await w.t.run((c: any) => c.db.insert("conversations", { user_id: w.mia, team_id: w.team, session_id: "s1", short_id: "abcdefg", started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", workspace: `team:${w.team}` } as any));
      return ((await w.as(w.max).query(api.conversations.listConversations, { filter: "team", limit: 5 } as any)) as any).conversations.map((x: any) => x.author_name);
    };
    expect(await authors(false)).toEqual(["mia.cole"]);
    expect(await authors(true)).toEqual(["Teammate"]);
  });
  // Cat has a GitHub login and no name: on main a lookup read her address, and her login reads when she hides it.
  const CAT = "cat@example.dev";
  test("the access log and the task lists name a person who shows only an address by it, not by their GitHub login", async () => {
    for (const hide of [false, true]) {
      const w = await hideWorld(hide);
      await w.t.run(async (c: any) => {
        await c.db.insert("access_log", { team_id: w.team, actor_user_id: w.cat, action: "open", object_table: "conversations", object_id: "c1", client: "web", at: 5, repeat_key: "k" });
        await c.db.insert("tasks", { short_id: "ct-1", user_id: w.cat, team_id: w.team, workspace: `team:${w.team}`, title: "Cart", status: "open", created_at: now, updated_at: now, assignee: String(w.cat) });
      });
      const log: any = await w.as(w.ada).query(api.accessLog.listForTeam, { team_id: w.team, paginationOpts: { numItems: 10, cursor: null } });
      expect(log.page[0].actor).toBe(hide ? "catgh" : CAT);
      const tasks: any = await w.as(w.ada).query(api.tasks.webList, { team_id: w.team, workspace: "team" } as any);
      const [t] = tasks.items;
      expect([t.creator?.name, t.assignee_info?.name]).toEqual(hide ? ["catgh", "catgh"] : [CAT, CAT]);
    }
  });
  test("the org tree and a role's card name a person who shows only an address by it, and the feed by the address", async () => {
    for (const hide of [false, true]) {
      const w = await hideWorld(hide);
      await w.t.run((c: any) => c.db.patch(w.team, { features: { org: true } }));
      const project = await w.t.run((c: any) => c.db.insert("projects", { title: "Cart", team_id: w.team, workspace: `team:${w.team}`, user_id: w.ada, created_at: now, updated_at: now } as any));
      const role = await w.t.run((c: any) => c.db.insert("org_roles", { name: "Release", handle: "release", host_user_id: w.ada, team_id: w.team, scope_type: "team", scope: { project_ids: [project], plan_ids: [] }, reports_to: { kind: "user", user_id: w.cat }, status: "active", created_at: now, updated_at: now }));
      const tree: any = await w.as(w.ada).query(api.org.tree, { team_id: w.team });
      expect(tree.people.find((p: any) => String(p.user_id ?? p.id) === String(w.cat))?.name).toBe(hide ? "catgh" : CAT);
      const card: any = await w.as(w.ada).query(api.org.roleCard, { role_id: String(role) });
      expect(card.reports_to.name).toBe(hide ? "catgh" : CAT);
      await w.t.run((c: any) => c.db.insert("tasks", { short_id: "ct-2", user_id: w.mia, team_id: w.team, workspace: `team:${w.team}`, title: "Cart", status: "open", project_id: project, created_at: now, updated_at: now, assignee: String(w.mia) }));
      const feed: any = await w.as(w.ada).query(api.org.scopeFeed, { role_id: String(role), kinds: ["task"] } as any);
      expect(feed.rows.map((r: any) => r.actor?.name)).toEqual([hide ? "Teammate" : MIA]);
    }
  });
  test("the name a person's own name or the part before the @ stands in for follows whether they hide", async () => {
    const { beforeOrNamed } = await import("./lib/personNaming");
    const namer = (address: string | null) => ({ name: async () => "Teammate", address: async () => address }) as any;
    expect(await beforeOrNamed(namer("a@example.dev"), { email: "a@example.dev" } as any, "a")).toBe("a");
    expect(await beforeOrNamed(namer("a@example.dev"), { email: "a@example.dev", hide_email: true } as any, "a")).toBe("Teammate");
    expect(await beforeOrNamed(namer("a@example.dev"), { email: "a@example.dev" } as any, "")).toBe("Teammate");
    expect(await beforeOrNamed(namer(null), { email: "a@example.dev" } as any, "a")).toBe("Teammate");
    expect(await beforeOrNamed(namer(null), { name: "Ann", email: "a@example.dev" } as any, "Ann")).toBe("Ann");
  });
});

describe("the names on a call", () => {
  // A client sent the speaker's address as the name: it reads as sent while the speaker hides nothing, and as the neutral word once they hide.
  const call = async (hide: boolean) => {
    const w: any = await hideWorld(hide);
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { features: { calls: true, org: true, transcripts: true, line: true } }));
    const id = await w.t.run((ctx: any) => ctx.db.insert("transcripts", { room_key: "rec:abcdefgh-1234", team_id: w.team, started_by: w.mia, status: "live", started_at: now, routes: [], last_seq: 0, participants: [{ id: String(w.mia), name: MIA }] } as any));
    await w.as(w.mia).mutation(api.transcripts.appendSegments, { transcript_id: id, segments: [{ speaker_id: String(w.mia), speaker_name: MIA, text: "hello", t0: 0, t1: 5 }] });
    // A row an older client wrote under a device's key names no person: the address it holds decides.
    await w.t.run((c: any) => c.db.insert("transcript_segments", { transcript_id: id, seq: 2, speaker_id: "mic", speaker_name: MIA, text: "old", t0: 6, t1: 7 }));
    await w.as(w.mia).mutation(api.transcripts.setRecordingScope, { transcript_id: id, team_id: w.team });
    const read = async (viewer: any) => {
      const r: any = await w.as(viewer).query(api.transcripts.webGetCall, { transcript_id: id });
      return [r.segments.map((x: any) => x.speaker_name), r.participants.map((p: any) => p.name)];
    };
    return { teammate: await read(w.max), self: await read(w.mia) };
  };
  test("a speaker's address reads as sent while they hide nothing, and as the neutral word once they hide", async () => {
    expect(await call(false)).toEqual({ teammate: [[MIA, MIA], [MIA]], self: [[MIA, MIA], [MIA]] });
    expect(await call(true)).toEqual({ teammate: [["Teammate", "Teammate"], ["Teammate"]], self: [["Teammate", "Teammate"], ["Teammate"]] });
  });
});

describe("the names a summary and a roster read", () => {
  const ALT = "mia.alt@example.dev";
  const seeded = async (hide: boolean) => {
    const w: any = await hideWorld(hide);
    await w.t.run((c: any) => c.db.patch(w.mia, { alternate_emails: [ALT] }));
    const id = await w.t.run((c: any) => c.db.insert("transcripts", { room_key: "rec:abcdefgh-5678", team_id: w.team, started_by: w.mia, status: "ended", started_at: now, routes: [], last_seq: 2, participants: [{ id: String(w.mia), name: ALT }] } as any));
    await w.t.run(async (c: any) => {
      await c.db.insert("transcript_segments", { transcript_id: id, seq: 1, speaker_id: String(w.mia), speaker_name: MIA, text: "one", t0: 0, t1: 1 });
      await c.db.insert("transcript_segments", { transcript_id: id, seq: 2, speaker_id: "spk:0", speaker_name: "Speaker 1", text: "two", t0: 2, t1: 3 });
    });
    return { w, id };
  };
  test("a roster name that is another address of a person reads by their id, and the lines of a call by who said them", async () => {
    const { internal } = await import("./_generated/api");
    for (const hide of [false, true]) {
      const { w, id } = await seeded(hide);
      const plain: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
      expect(plain.participants.map((p: any) => p.name)).toEqual([hide ? "Teammate" : ALT]);
      expect(plain.lines.map((l: any) => l.speaker)).toEqual([hide ? "Teammate" : MIA, "Speaker 1"]);
      await w.t.run((c: any) => c.db.patch(id, { speakers: [{ key: "spk:0", user_id: w.mia, name: ALT, source: "person" }] }));
      const assigned: any = await w.t.query(internal.transcripts.getForSummary, { transcript_id: id });
      expect(assigned.lines.map((l: any) => l.speaker)).toEqual([hide ? "Teammate" : MIA, hide ? "Teammate" : ALT]);
    }
  });
});

describe("the Slack people of a team", () => {
  test("a Slack person linked to a teammate who hides their address shows none to anyone else", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("slack_installations", { workspace_id: "W1", bot_user_id: "B1", bot_token: "t", team_id: w.team, installed_by_user_id: w.ada, created_at: 1, updated_at: 1 } as any);
      await ctx.db.insert("slack_users", { workspace_id: "W1", slack_user_id: "ULINK", name: "mia", email: "other.address@example.dev", codecast_user_id: w.mia, fetched_at: 1 } as any);
    });
    const of = async (viewer: any) => ((await w.as(viewer).query(api.slackSync.listSlackPeople, { team_id: w.team }) as any).people as any[]).map((p) => p.email);
    expect(await of(w.max)).toEqual([null]);
    expect(await of(w.mia)).toEqual(["other.address@example.dev"]);
  });
});
