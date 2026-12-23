import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { formatJointMessage } from "@codecast/shared/contracts/jointMessage";
import { api, internal } from "./_generated/api";
import { makeMemoGet, stampInboxViewerFields } from "./conversations";
import { composerSendContent } from "./sendAttribution";
import { performSessionSend } from "./pendingMessages";
import { hidingAddresses, personNamer } from "./lib/personNaming";
import { hideWorld, MIA } from "./hideEmail.testkit";

setDefaultTimeout(60_000);

const MARKER = /mia\.cole/i;
const now = 1_700_000_000_000;

async function session(w: Awaited<ReturnType<typeof hideWorld>>, owner: any, short: string, extra: Record<string, unknown> = {}) {
  return w.t.run((ctx: any) =>
    ctx.db.insert("conversations", { user_id: owner, team_id: w.team, session_id: `s-${short}`, short_id: short, started_at: now, updated_at: now, message_count: 1, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: "T", workspace: `team:${w.team}`, ...extra }));
}

describe("a nameless person who hides her address", () => {
  test("is not named by her address in the invite an outsider gets", async () => {
    const w = await hideWorld(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.team, { features: { calls: true } }));
    await w.t.run(async (ctx: any) => {
      const m = await ctx.db.query("team_memberships").withIndex("by_user_team", (q: any) => q.eq("user_id", w.mia).eq("team_id", w.team)).first();
      await ctx.db.patch(m._id, { role: "admin" });
    });
    expect(await w.as(w.mia).mutation(api.teams.sendInviteEmail, { team_id: w.team, email: "outside@else.dev" })).toEqual({ sent: true });
    const jobs = await w.t.run((ctx: any) => ctx.db.system.query("_scheduled_functions").collect());
    const invite = jobs.filter((j: any) => /sendTeamInvite/.test(j.name));
    expect(invite.length).toBe(1);
    expect(JSON.stringify(invite[0].args)).not.toMatch(MARKER);
    expect(invite[0].args[0].inviter_name).toBe("A teammate");
  });

  test("is not an owner to read about in a debug read, even for a co-owner of her session", async () => {
    const w = await hideWorld(true);
    const conv = await session(w, w.mia, "jxabcde");
    await w.t.run((ctx: any) => ctx.db.insert("session_owners", { conversation_id: conv, user_id: w.max, added_by: w.mia, added_at: now, created_at: now }));
    const r: any = await w.as(w.max).query(api.conversations.debugConversationVisibility, { conversation_id: conv });
    expect(JSON.stringify(r)).not.toMatch(MARKER);
  });

  test("signs a joint send as the neutral name, and still accepts the part before the @ an old tab signed with", async () => {
    const w = await hideWorld(true);
    const conv = await session(w, w.mia, "jxabcde");
    const body = formatJointMessage([{ from: "mia.cole", body: "mine" }, { from: "Max", body: "his draft" }]);
    const out = await w.t.run(async (ctx: any) => {
      await ctx.db.insert("doc_presence", { doc_id: `compose:${conv}`, user_id: w.max, user_name: "Max", user_color: "#fff", draft_text: "his draft", updated_at: Date.now() });
      return composerSendContent(ctx, conv, w.mia, body);
    });
    expect(out).not.toMatch(MARKER);
    expect(out).toContain("mine");
    expect(out).toContain("his draft");
  });

  test("sends into a teammate's session without the part before the @ in what is stored", async () => {
    const w = await hideWorld(true);
    const conv = await session(w, w.max, "jxbcdef");
    const body = formatJointMessage([{ from: "mia.cole", body: "mine" }, { from: "Max", body: "his draft" }]);
    const stored = await w.t.run(async (ctx: any) => {
      await ctx.db.insert("collab_grants", { conversation_id: conv, grantee_user_id: w.mia, owner_user_id: w.max, status: "granted", created_at: now, updated_at: now });
      await ctx.db.insert("managed_sessions", { user_id: w.max, conversation_id: conv, session_id: "s-jxbcdef", last_heartbeat: Date.now() - 5000, agent_status: "idle" });
      await ctx.db.insert("doc_presence", { doc_id: `compose:${conv}`, user_id: w.max, user_name: "Max", user_color: "#fff", draft_text: "his draft", updated_at: Date.now() });
      await performSessionSend(ctx, w.mia, { to: "jxbcdef", body, direct: true });
      return (await ctx.db.query("pending_messages").collect()).map((p: any) => p.content as string);
    });
    expect(stored.length).toBeGreaterThan(0);
    for (const c of stored) expect(c).not.toMatch(MARKER);
  });

  test("keeps the Claude and Codex account of her session to herself, on the session and in the inbox", async () => {
    const w = await hideWorld(true);
    const conv = await session(w, w.mia, "jxabcde", { cc_account: "mia.cole", codex_account: "mia.cole" });
    const asMax: any = await w.as(w.max).query(api.conversations.getConversationWithMeta, { conversation_id: conv });
    expect(JSON.stringify(asMax)).not.toMatch(MARKER);
    const mine: any = await w.as(w.mia).query(api.conversations.getConversationWithMeta, { conversation_id: conv });
    expect(JSON.stringify(mine)).toMatch(MARKER);
    const row = (viewer: any) => w.t.run(async (ctx: any) => {
      const r: any = {};
      await stampInboxViewerFields(r, await ctx.db.get(conv), viewer, null, makeMemoGet(ctx));
      return r;
    });
    expect(JSON.stringify(await row(w.max))).not.toMatch(MARKER);
    expect(await row(w.mia)).toMatchObject({ cc_account: "mia.cole", codex_account: "mia.cole" });
  });

  test("is not listed among a page's viewers when she opens it signed in, or when her address is the primary one in any spelling", async () => {
    const w = await hideWorld(true);
    await w.t.run(async (ctx: any) => {
      const a = await ctx.db.insert("artifacts", { slug: "pg1", title: "P", kind: "html", html: "x", content: "x", user_id: w.max, team_id: w.team, workspace: `team:${w.team}`, owner_key: "ok1", version: 1, created_at: 1, updated_at: 1 });
      await ctx.db.insert("artifact_viewers", { artifact_id: a, email: MIA, first_seen: 1, last_seen: 1, view_count: 1 });
      await ctx.db.insert("artifact_viewers", { artifact_id: a, email: "someone@else.dev", first_seen: 1, last_seen: 1, view_count: 1 });
      await ctx.db.insert("artifact_identities", { artifact_id: a, user_id: w.mia, token: "tok-mia", created_at: 1 });
    });
    const panel: any = await w.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
    expect(panel.viewers.map((v: any) => v.email).sort()).toEqual(["Teammate", "someone@else.dev"]);
    // A signed-in reader who hides her address is not listed by the address she typed.
    await w.t.mutation(api.artifacts.recordView, { slug: "pg1", email: "mia.second@example.dev", identity_token: "tok-mia" });
    const after: any = await w.t.query(internal.artifacts.ownerPanel, { slug: "pg1", owner_key: "ok1" });
    expect(after.viewers.map((v: any) => v.email)).not.toContain("mia.second@example.dev");
  });

  test("looks an address up by index only, in the spelling written and in lower case", async () => {
    const w = await hideWorld(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.mia, { email: "mia.cole@example.dev" }));
    const seen = await w.t.run(async (ctx: any) => {
      const tables: string[] = [];
      let scanned = false;
      const db = new Proxy(ctx.db, {
        get(target: any, key) {
          if (key === "query") return (table: string) => {
            tables.push(table);
            const q = target.query(table);
            return new Proxy(q, { get(t: any, k) { if (k === "collect" || k === "take" || k === "paginate" || k === "filter") scanned = true; const v = t[k]; return typeof v === "function" ? v.bind(t) : v; } });
          };
          const v = target[key]; return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const hiding = [...(await hidingAddresses({ db }, ["MIA.COLE@example.dev", "nobody@example.dev"]))];
      return { hiding, scanned, tables };
    });
    expect(seen.scanned).toBe(false);
    expect(seen.hiding).toEqual(["MIA.COLE@example.dev"]);
  });

  test("is not handed to the machine's admin as the git identity of the member who joins", async () => {
    const w = await hideWorld(true);
    const token: any = await w.as(w.ada).mutation(api.apiTokens.createToken, { name: "t" });
    const apiToken = typeof token === "string" ? token : token.token ?? token.api_token;
    const claim = async (github?: string) => w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.mia, { github_username: github });
      const host = await ctx.db.insert("team_hosts", { team_id: w.team, name: "box", host_key: "k1", admin_user_id: w.ada, admin_device_id: "d1", admin_linux_user: "adm", platform: "linux", created_at: now });
      return ctx.db.insert("team_host_members", { host_id: host, user_id: w.mia, linux_user: "u1", status: "joining", voucher: "v", requested_at: now });
    }).then((member: any) => w.t.mutation(api.teamHosts.claimMember, { api_token: apiToken, member_id: member }));
    const noLogin: any = await claim();
    expect(JSON.stringify(noLogin)).not.toMatch(MARKER);
    expect(noLogin.action).toBe("add");
    expect(noLogin.name).toBe("Teammate");
    expect(noLogin.email).toBe("codecast@local");
    const withLogin: any = await claim("miacole");
    expect(JSON.stringify(withLogin)).not.toMatch(MARKER);
    expect(withLogin.name).toBe("miacole");
    expect(withLogin.email).toBe("miacole@users.noreply.github.com");
  });
});

describe("naming forty owners", () => {
  test("reads the reader's memberships once and each team's roster once", async () => {
    const w = await hideWorld(false);
    const owners = await w.t.run(async (ctx: any) => {
      const ids: any[] = [];
      for (let i = 0; i < 40; i++) {
        const u = await ctx.db.insert("users", { email: `p${i}@example.dev` });
        await ctx.db.insert("team_memberships", { user_id: u, team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
        ids.push(u);
      }
      return ids;
    });
    const reads = await w.t.run(async (ctx: any) => {
      const counts: Record<string, number> = {};
      const db = new Proxy(ctx.db, {
        get(target: any, key) {
          if (key === "query") return (table: string) => { counts[table] = (counts[table] ?? 0) + 1; return target.query(table); };
          const v = target[key]; return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const namer = personNamer({ db }, w.max);
      const named: string[] = [];
      for (const id of owners) named.push(await namer.name(await ctx.db.get(id)));
      return { counts, named };
    });
    expect(reads.named).toEqual(owners.map((_: any, i: number) => `p${i}@example.dev`));
    // Reader's memberships (1) + the first people one by one (3) + the roster of the one team (1).
    expect(reads.counts.team_memberships).toBeLessThanOrEqual(5);
  });
});

describe("a list of forty owners who show no name", () => {
  test("costs the reader's memberships and one roster, not a read for each owner", async () => {
    const w = await hideWorld(false);
    await w.t.run(async (ctx: any) => {
      for (let i = 0; i < 40; i++) {
        const u = await ctx.db.insert("users", { email: `p${i}@example.dev` });
        await ctx.db.insert("team_memberships", { user_id: u, team_id: w.team, role: "member", joined_at: 1, visibility: "full" });
        await ctx.db.insert("conversations", { user_id: u, team_id: w.team, session_id: `z${i}`, short_id: `zz${String(i).padStart(5, "0")}`, started_at: now, updated_at: now - i, message_count: 3, status: "active", agent_type: "claude_code", is_private: false, team_visibility: "full", title: `T${i}`, workspace: `team:${w.team}` });
      }
    });
    const tk: any = await w.as(w.max).mutation(api.apiTokens.createToken, { name: "t" });
    const apiToken = typeof tk === "string" ? tk : tk.token ?? tk.api_token;
    const memberships = async (fn: any, args: any) => w.t.run(async (ctx: any) => {
      const counts: Record<string, number> = {};
      const db = new Proxy(ctx.db, {
        get(target: any, key) {
          if (key === "query") return (table: string) => { counts[table] = (counts[table] ?? 0) + 1; return target.query(table); };
          const v = target[key]; return typeof v === "function" ? v.bind(target) : v;
        },
      });
      const r: any = await fn._handler({ ...ctx, db, auth: { getUserIdentity: async () => ({ subject: `${w.max}|session` }) } }, args);
      const rows = Array.isArray(r) ? r : r?.conversations ?? r?.sessions ?? r?.results ?? r?.items ?? [];
      return { reads: counts.team_memberships ?? 0, rows: rows.length };
    });
    const conv = await import("./conversations");
    const lists: Array<[string, any, any]> = [
      ["listConversations", conv.listConversations, { filter: "team", limit: 40, activeTeamId: w.team, active_team_id: w.team }],
      ["feedForCLI", conv.feedForCLI, { api_token: apiToken, limit: 40, team_id: w.team }],
    ];
    for (const [name, fn, args] of lists) {
      const r = await memberships(fn, args);
      console.log(`forty owners ${name}: ${r.rows} rows, ${r.reads} membership reads`);
      expect(r.rows).toBeGreaterThanOrEqual(30);
      expect(r.reads).toBeLessThanOrEqual(10);
    }
  });
});
