// A session that runs on a login somebody else shared shows its account as a label while the sharer hides their
// address (`pool-teammate-<tail>`, or `pool-removed` for a copy that stands for nothing). The failed start's error
// holds the profile name as the machine wrote it, so a reader who gets the error as stored read the sharer's name in
// it: the session's own person and a teammate who may read the account alike. The error is read through the same
// masks as the account field, in every place that hands it out as stored.
//
// Made-up people: Max runs the session on a machine that holds two pooled logins, Mia's (`pool-mia.cole`) and Sam's
// (`pool-sam.b`), and one of his own. Ada is a teammate who may read Max's account. Mia and Sam both hide their
// address, or neither does.

import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { shareTail } from "./lib/poolLogins";
import { setDeviceAccountNames } from "./lib/deviceAccountNames";
import { collectLiveActivitySessions } from "./lib/liveActivitySessions";
import { readRangePage } from "./syncLog";
import { stampInboxViewerFields, makeMemoGet } from "./conversations";

const SAM = "sam.b@example.dev";
const REAL = /mia\.cole|sam\.b/i;
const ERRORS = {
  // The error quotes the session's own pooled account.
  own: (n: { mia: string }) => `Not started: no saved account named "${n.mia}" on this machine. Sign into it, then run: cast accounts save ${n.mia}`,
  // The error lists the machine's saved accounts, among them one the session does not run on.
  listed: (n: { mia: string; sam: string }) => `Not started: no saved account named "own" on this machine (saved: own, ${n.mia}, ${n.sam}). Sign into it, then run: cast accounts save own`,
} as const;
type Kind = keyof typeof ERRORS | "stranger";

async function world(sharersHide: boolean) {
  const w = await hideWorld(sharersHide);
  const now = Date.now();
  const ids = await w.t.run(async (ctx: any) => {
    const usage = { fetched_at: now - 1000, session: { percent: 10, resets_at: now + 3_600_000 }, weekly: { percent: 41, resets_at: now + 86_400_000 } };
    const token = { expires_at: now + 1e9 };
    const sam = await ctx.db.insert("users", { name: "Sam", email: SAM, ...(sharersHide ? { hide_email: true } : {}) } as any);
    await ctx.db.insert("team_memberships", { user_id: sam, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
    const miaShare = await ctx.db.insert("account_shares", { user_id: w.mia, provider: "claude", email: MIA, holder_device_id: "mia-mac", team_id: w.team, shared_at: 1 } as any);
    const samShare = await ctx.db.insert("account_shares", { user_id: sam, provider: "claude", email: SAM, holder_device_id: "sam-mac", team_id: w.team, shared_at: 2 } as any);
    const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "Box", host_key: "hk", admin_user_id: w.ada, admin_device_id: "ada-box", admin_linux_user: "ada", platform: "linux", created_at: 1 } as any);
    await ctx.db.insert("team_host_members", { host_id: host, user_id: w.max, linux_user: "max", device_id: "max-box", status: "ready", requested_at: 1 } as any);
    await ctx.db.insert("devices", { user_id: w.max, device_id: "max-box", label: "max-box", last_seen: now, provider_key_pubkey: "pk", cc_accounts: { active_email: "max.viewer@example.dev", active_since: now - 1000, profiles: [
      { name: "own", email: "max.viewer@example.dev", token, usage },
      { name: "pool-mia.cole", email: MIA, pool_share_id: String(miaShare), token, usage },
      { name: "pool-sam.b", email: SAM, pool_share_id: String(samShare), token, usage },
    ] } } as any);
    // The heartbeat writes the machine's row of names; a name on no machine is found through the shares instead.
    const device = await ctx.db.query("devices").withIndex("by_user_id", (q: any) => q.eq("user_id", w.max)).first();
    if (device) await setDeviceAccountNames(ctx, w.max, "max-box", device);
    return { miaShare, samShare };
  });
  // What the account field and the error read as, to the reader who may read the account.
  const label = { mia: sharersHide ? `pool-teammate-${shareTail(String(ids.miaShare))}` : "pool-mia.cole", sam: sharersHide ? `pool-sam-${shareTail(String(ids.samShare))}` : "pool-sam.b" };
  const stored = { mia: "pool-mia.cole", sam: "pool-sam.b" };

  const session = (kind: Kind, error: string) => w.t.run(async (ctx: any) => ctx.db.insert("conversations", {
    user_id: w.max, team_id: w.team, session_id: `s-${kind}`, short_id: `pool-${kind}`.slice(0, 12), started_at: 1, updated_at: now, message_count: 3, is_private: false, team_visibility: "full",
    status: "active", agent_type: "claude_code", owner_device_id: "max-box", workspace: `team:${w.team}`,
    // The session of a stranger to the pool runs on the person's own login.
    cc_account: kind === "stranger" ? "own" : "pool-mia.cole", session_error: error,
  } as any));

  const reader = (who: "max" | "ada") => (who === "max" ? w.as(w.max) : w.as(w.ada));
  /** Every place that hands the error out, as one reader reads it. */
  const reads = async (who: "max" | "ada", conv: any) => {
    const c = reader(who);
    const q = (name: string, args: any = { conversation_id: conv }) => c.query((api as any).conversations[name], args) as Promise<any>;
    const row = (r: any) => (r?.sessions ?? []).find((s: any) => String(s._id) === String(conv));
    const inbox = row(await (who === "max" ? q("listInboxSessions", {}) : q("listTeamInboxSessions", {})));
    const key = who === "max" ? `user:${w.max}` : `team:${w.team}`;
    const viewer = { userId: String(w[who]), heldKeys: new Set<string>(who === "max" ? [key] : [key, `user:${w.ada}`]) };
    // The log carries the error alone in one row and with the account in another.
    const error = (await w.t.run((ctx: any) => ctx.db.get(conv)) as any).session_error;
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("sync_actions", { scope_key: key, position: 1, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 1, patch: { session_error: error }, access_owner: String(w.max), access_key: `team:${w.team}` } as any);
      await ctx.db.insert("sync_actions", { scope_key: key, position: 2, entity_type: "conversations", entity_id: String(conv), op: "upsert", ts: 2, patch: { cc_account: "pool-mia.cole", session_error: error }, access_owner: String(w.max), access_key: `team:${w.team}` } as any);
    });
    const page: any = await w.t.run((ctx: any) => readRangePage(ctx.db, key as any, 0, 10, viewer, { cargo: true }));
    // The strip of the person who runs it, or of the teammate who runs it with them.
    await w.t.run((ctx: any) => ctx.db.insert("managed_sessions", { session_id: `ms-${who}-${String(conv).slice(-4)}`, user_id: w[who], conversation_id: conv, pid: 1, last_heartbeat: Date.now(), agent_status: "working", agent_status_updated_at: Date.now(), started_at: Date.now() } as any));
    const strip = await w.t.run((ctx: any) => collectLiveActivitySessions(ctx, w[who], Date.now()));
    const stamped: any = { session_error: error };
    await w.t.run(async (ctx: any) => { await stampInboxViewerFields(stamped, await ctx.db.get(conv), w[who], null, makeMemoGet(ctx)); });
    return {
      getConversation: await q("getConversation"),
      getConversationWithMeta: await q("getConversationWithMeta"),
      getConversationPublic: (await q("getConversationPublic"))?.conversation,
      inbox,
      stamped,
      logError: page.actions.find((a: any) => a.entity_id === String(conv) && a.position === 1)?.patch?.session_error as string | undefined,
      logWithAccount: page.actions.find((a: any) => a.entity_id === String(conv) && a.position === 2)?.patch as any,
      strip: strip.find((s: any) => s.id === String(conv))?.detail as string | undefined,
    };
  };
  return { ...w, ...ids, label, stored, session, reads, now };
}

/** Each place's error text, from a reads() result. */
const errorsOf = (r: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["reads"]>>) => ({
  getConversation: r.getConversation?.session_error,
  getConversationWithMeta: r.getConversationWithMeta?.session_error,
  getConversationPublic: r.getConversationPublic?.session_error,
  inbox: r.inbox?.session_error,
  stamped: r.stamped.session_error,
  logError: r.logError,
  logWithAccount: r.logWithAccount?.session_error,
  strip: r.strip,
});

for (const reader of ["max", "ada"] as const) {
  describe(`a sharer who hides their address, read by ${reader === "max" ? "the session's person" : "a teammate who may read the account"}`, () => {
    for (const kind of ["own", "listed", "stranger"] as const) {
      test(`the pooled names in the error ${kind === "own" ? "are the session's own account" : kind === "listed" ? "list the machine's other saved accounts" : "belong to a session that has no pooled account"} read as labels`, async () => {
        const w = await world(true);
        const text = kind === "stranger" ? ERRORS.own(w.stored) : ERRORS[kind](w.stored);
        const conv = await w.session(kind, text);
        const seen = errorsOf(await w.reads(reader, conv));
        for (const [place, error] of Object.entries(seen)) {
          expect([place, String(error)]).toEqual([place, expect.not.stringMatching(REAL)]);
          // It still says what happened, with the label where the name was.
          expect([place, String(error)]).toEqual([place, expect.stringContaining("no saved account named")]);
        }
        // The same label as the account field shows.
        if (kind !== "stranger") {
          const account = (await w.reads(reader, conv)).getConversation?.cc_account;
          expect(account).toBe(w.label.mia);
          for (const place of ["getConversation", "getConversationWithMeta", "getConversationPublic", "inbox", "stamped"] as const) expect([place, seen[place]]).toEqual([place, expect.stringContaining(account)]);
        }
        if (kind === "listed") for (const place of ["getConversation", "inbox"] as const) expect(seen[place]).toContain(w.label.sam);
      });
    }

    test("a name two of the person's machines give to two shares reads as the label on the machine the session ran on", async () => {
      const w = await world(true);
      // Another machine of Max's, which sorts first, holds a copy of Sam's login under the very name Mia's copy has on max-box.
      await w.t.run(async (ctx: any) => {
        const id = await ctx.db.insert("devices", { user_id: w.max, device_id: "aa-box", label: "aa-box", last_seen: w.now, provider_key_pubkey: "pk", cc_accounts: { active_email: "max.viewer@example.dev", active_since: w.now - 1000, profiles: [
          { name: "pool-mia.cole", email: SAM, pool_share_id: String(w.samShare), token: { expires_at: w.now + 1e9 } },
        ] } } as any);
        await setDeviceAccountNames(ctx, w.max, "aa-box", await ctx.db.get(id));
      });
      const conv = await w.session("own", ERRORS.own(w.stored));
      const seen = errorsOf(await w.reads(reader, conv));
      const account = (await w.reads(reader, conv)).getConversation?.cc_account;
      expect(account).toBe(w.label.mia);
      for (const [place, error] of Object.entries(seen)) expect([place, String(error)]).toEqual([place, expect.stringContaining(`"${account}"`)]);
    });

    test("a name clipped by the strip cannot leak: the error is masked before it is cut", async () => {
      const w = await world(true);
      // The real name starts a few characters before the strip's cut.
      const text = `${"x".repeat(80)} pool-mia.cole is not on this machine`;
      const conv = await w.session("own", text);
      const detail = (await w.reads(reader, conv)).strip!;
      expect(detail).not.toMatch(/pool-mi|mia|cole/i);
    });

    test("a login beside the pool name reads as the sharer's label, and a login alone on a session that runs on the copy does too", async () => {
      const w = await world(true);
      const both = await w.session("own", `Not started: ${MIA} did not match pool-mia.cole`);
      const seenBoth = errorsOf(await w.reads(reader, both));
      for (const [place, error] of Object.entries(seenBoth)) expect([place, String(error)]).toEqual([place, expect.not.stringMatching(/mia\.cole/i)]);
      const alone = await w.session("listed", `Not started: could not sign in as ${MIA}`);
      const seenAlone = errorsOf(await w.reads(reader, alone));
      // A log row that carries the error alone names no account, so a login alone in it has nothing to be placed by: left as stored.
      for (const [place, error] of Object.entries(seenAlone)) if (place !== "logError") expect([place, String(error)]).toEqual([place, expect.not.stringMatching(/mia\.cole/i)]);
    });
  });

  describe(`a sharer who hides nothing, read by ${reader === "max" ? "the session's person" : "a teammate who may read the account"}`, () => {
    for (const kind of ["own", "listed", "stranger"] as const) {
      test(`the error is read as stored (${kind})`, async () => {
        const w = await world(false);
        const text = kind === "stranger" ? ERRORS.own(w.stored) : ERRORS[kind](w.stored);
        const conv = await w.session(kind, text);
        const r = await w.reads(reader, conv);
        for (const [place, error] of Object.entries(errorsOf(r))) {
          if (place === "strip") expect(text.startsWith(String(error).replace(/…$/, ""))).toBe(true);
          else expect([place, error]).toEqual([place, text]);
        }
        if (kind !== "stranger") expect(r.getConversation?.cc_account).toBe("pool-mia.cole");
      });
    }
  });
}

describe("a teammate of a person who hides their own address", () => {
  test("still reads the fixed text, and no label of the sharer either", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.max, { hide_email: true }));
    const conv = await w.session("own", ERRORS.own(w.stored));
    const seen = errorsOf(await w.reads("ada", conv));
    for (const [place, error] of Object.entries(seen)) {
      expect([place, error]).toEqual([place, expect.stringContaining("cannot be used on this machine")]);
      expect([place, String(error)]).toEqual([place, expect.not.stringMatching(/pool-|mia|sam/i)]);
    }
  });

  test("reads the fixed text for an error that holds only a pooled name, in words nobody knows", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.max, { hide_email: true }));
    const conv = await w.session("own", "could not use pool-sam.b today");
    const seen = errorsOf(await w.reads("ada", conv));
    for (const [place, error] of Object.entries(seen)) expect([place, String(error)]).toEqual([place, expect.not.stringMatching(/pool-sam|sam\.b/i)]);
  });
});

describe("an error with no pool name costs no read of the machine's accounts", () => {
  test("a pooled session's ordinary error and a plain session's error read as they are, and nothing is looked up for them", async () => {
    const w = await world(true);
    const conv = await w.session("own", "API Error: 500 internal server error");
    const stranger = await w.session("stranger", "Waiting for your laptop to come online to prepare the cloud host");
    const seen = errorsOf(await w.reads("max", conv));
    for (const [place, error] of Object.entries(seen)) if (place !== "strip") expect([place, error]).toEqual([place, "API Error: 500 internal server error"]);
    // The masks are asked for in a live read only through livePoolMasks, whose first read is the machine's account names.
    const reads: string[] = [];
    await w.t.run(async (ctx: any) => {
      const db = new Proxy(ctx.db, { get: (target: any, prop: string) => (prop === "query" ? (t: string) => { if (t === "device_account_names") reads.push(t); return target.query(t); } : typeof target[prop] === "function" ? target[prop].bind(target) : target[prop]) });
      const row: any = { session_error: "Waiting for your laptop to come online to prepare the cloud host" };
      await stampInboxViewerFields(row, await ctx.db.get(stranger), w.max, null, makeMemoGet({ ...ctx, db }));
      expect(row.session_error).toBe("Waiting for your laptop to come online to prepare the cloud host");
    });
    expect(reads).toEqual([]);
  });
});
