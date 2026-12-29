// #602: an address or a fallback name goes only to a reader the query PROVED shares a team with the person, and
// a person who hides nothing keeps what they read before. The owner, author and sender helpers used to assert
// "teammate" from the access level alone.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld } from "./hideEmail.testkit";
import { performListOwners } from "./sessionOwnership";
import { conversationAuthorForAccess } from "./lib/conversationBasics";
import { personNamer } from "./lib/personNaming";
import { pendingAuthors, personNameForAccess } from "./sendAttribution";

const STRANGER = "stranger.nobody@example.dev";
const FORMER = "former.mate@example.dev";

async function worldWithOutsiders(hide: boolean) {
  const w = await hideWorld(hide);
  const ids = await w.t.run(async (ctx) => {
    const stranger = await ctx.db.insert("users", { email: STRANGER } as any);
    await ctx.db.insert("team_memberships", { user_id: stranger, team_id: w.other, role: "member", joined_at: 1, visibility: "full" } as any);
    const former = await ctx.db.insert("users", { email: FORMER } as any); // left the team: no membership row
    const conv = await ctx.db.insert("conversations", { user_id: w.max, team_id: w.team, session_id: "s1", short_id: "abcdefg", started_at: 1, updated_at: 1, message_count: 1, status: "completed", agent_type: "claude_code", is_private: false, team_visibility: "full" } as any);
    for (const user_id of [stranger, former, w.mia]) await ctx.db.insert("session_owners", { conversation_id: conv, user_id, added_by: w.max, added_at: 1 } as any);
    return { stranger, former, conv };
  });
  return { ...w, ...ids };
}

for (const hide of [false, true]) {
  describe(`proof of a shared team, Mia ${hide ? "hides" : "shows"} her address`, () => {
    test("the owners list gives an address and a fallback name only for an owner who shares a team with the reader", async () => {
      const w = await worldWithOutsiders(hide);
      const out: any = await w.t.run((ctx) => performListOwners(ctx as any, w.max, "abcdefg"));
      const byId = new Map(out.owners.map((o: any) => [o.user_id, o]));
      const stranger: any = byId.get(String(w.stranger));
      const former: any = byId.get(String(w.former));
      const mia: any = byId.get(String(w.mia));
      expect(stranger.email).toBeNull();
      expect(stranger.display_name).toBe("Teammate");
      expect(former.email).toBeNull();
      expect(former.display_name).toBe("Teammate");
      expect(mia.email).toBe(hide ? null : "mia.cole@example.dev");
      expect(JSON.stringify(out)).not.toContain(STRANGER);
      expect(JSON.stringify(out)).not.toContain(FORMER);
    });

    test("the terminal's owner list carries a name for a nameless owner, the web's does not", async () => {
      const w = await worldWithOutsiders(hide);
      const token = "tok-owners-" + (hide ? "h" : "s");
      await w.t.run(async (ctx) => {
        await ctx.db.insert("api_tokens", { user_id: w.max, token_hash: await hashToken(token), name: "cli", created_at: 1, last_used_at: 1 } as any);
      });
      const terminal: any = await w.t.query(api.sessionOwnership.listOwners, { session_id: "abcdefg", api_token: token });
      const mia = terminal.owners.find((o: any) => o.user_id === String(w.mia));
      expect(mia.name).toBe(hide ? "Teammate" : "mia.cole@example.dev");
      expect(JSON.stringify(terminal)).not.toContain(STRANGER);
      expect(terminal.owners.find((o: any) => o.user_id === String(w.stranger)).name).toBe("Teammate");
      const web: any = await w.as(w.max).query(api.sessionOwnership.listOwners, { session_id: "abcdefg" });
      expect(web.owners.find((o: any) => o.user_id === String(w.mia)).name).toBeNull();
    });

    test("a session's author and a queued message's sender are named only as the namer proves", async () => {
      const w = await worldWithOutsiders(hide);
      await w.t.run(async (ctx) => {
        const stranger: any = await ctx.db.get(w.stranger);
        const asMax = personNamer(ctx, w.max);
        expect(await conversationAuthorForAccess(stranger, "team", asMax)).toMatchObject({ name: "Teammate", email: null });
        expect(await personNameForAccess(stranger, "team", asMax)).toBe("Teammate");
        const authors = await pendingAuthors(ctx, [{ from_user_id: w.stranger }], "team", w.max);
        expect(authors.get(String(w.stranger))?.name).toBe("Teammate");
      });
    });
  });
}
