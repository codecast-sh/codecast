// #602 surfaces, inbox rows and CLI feeds: with a person's address shown a teammate reads it as before, with it
// hidden no row, feed, card or name gives it to anyone but themselves.
import { describe, expect, test } from "bun:test";
import { makeMemoGet, stampInboxViewerFields } from "./conversations";
import { findMemberByName } from "./lib/personNaming";
import { conversationAuthorForAccess } from "./lib/conversationBasics";
import { personNameForAccess, pendingAuthors } from "./sendAttribution";
import { personNamer } from "./lib/personNaming";
import { sessionCardFor } from "./lib/sessionCard";
import { MIA, calledByTeammate, hideWorld, shownToTeammate } from "./hideEmail.testkit";

for (const hide of [false, true]) {
  describe(`inbox rows and feeds, the address ${hide ? "hidden" : "shown"}`, () => {
    test("an inbox row names its author and owner for a teammate", async () => {
      const w = await hideWorld(hide);
      const row: any = await w.t.run(async (ctx) => {
        const conv = { user_id: w.mia, owner_user_id: w.mia };
        const r: any = {};
        await stampInboxViewerFields(r, conv, w.max, null, makeMemoGet(ctx));
        return r;
      });
      expect(row.author_email ?? null).toBe(shownToTeammate(hide));
      expect(row.owner_email ?? null).toBe(shownToTeammate(hide));
      expect(row.author_name).toBe(calledByTeammate(hide));
      expect(JSON.stringify(row).includes(MIA)).toBe(!hide);
    });

    test("a viewer on no team with her reads no address either way", async () => {
      const w = await hideWorld(hide);
      const row: any = await w.t.run(async (ctx) => {
        const r: any = {};
        await stampInboxViewerFields(r, { user_id: w.mia, owner_user_id: w.mia }, w.out, null, makeMemoGet(ctx));
        return r;
      });
      expect(row.author_email).toBeNull();
      expect(row.owner_email).toBeNull();
      expect(JSON.stringify(row)).not.toContain(MIA);
    });

    test("she reads her own address on a row she runs", async () => {
      const w = await hideWorld(hide);
      const row: any = await w.t.run(async (ctx) => {
        const r: any = {};
        await stampInboxViewerFields(r, { user_id: w.max, owner_user_id: w.mia }, w.mia, null, makeMemoGet(ctx));
        return r;
      });
      expect(row.owner_email).toBe(MIA);
    });

    test("--member finds her by address only while it is shown, and always by name", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const users = [await ctx.db.get(w.mia), await ctx.db.get(w.max)] as any[];
        const namer = personNamer(ctx, w.max);
        expect((await findMemberByName(namer, users, "mia.cole"))?._id).toBe(hide ? undefined : w.mia);
        expect((await findMemberByName(namer, users, "max"))?._id).toBe(w.max);
      });
    });

    test("a session's author and a queued message's sender are named as a teammate may read them", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const mia: any = await ctx.db.get(w.mia);
        const asMax = personNamer(ctx, w.max);
        expect((await conversationAuthorForAccess(mia, "team", asMax))?.email ?? null).toBe(shownToTeammate(hide));
        expect((await conversationAuthorForAccess(mia, "team", asMax))?.name).toBe(calledByTeammate(hide));
        expect(await personNameForAccess(mia, "team", asMax)).toBe(hide ? "Teammate" : MIA.split("@")[0]);
        expect(await personNameForAccess(mia, "owner", personNamer(ctx, w.mia))).toBe(MIA.split("@")[0]);
        const authors = await pendingAuthors(ctx, [{ from_user_id: w.mia }], "team", w.max);
        expect(authors.get(String(w.mia))?.name).toBe(hide ? "Teammate" : MIA.split("@")[0]);
        // A share-link viewer never reads it, hidden or not.
        expect(await personNameForAccess(mia, "shared", asMax)).toBe("A teammate");
        expect(await conversationAuthorForAccess(mia, "shared", asMax)).toEqual({ name: "A teammate", avatar_url: null });
      });
    });

    test("a session card names its author", async () => {
      const w = await hideWorld(hide);
      const card = await w.t.run(async (ctx) => {
        const conv = await ctx.db.insert("conversations", {
          user_id: w.mia, team_id: w.team, session_id: "s1", started_at: 1, updated_at: 1, message_count: 1,
          status: "completed", agent_type: "claude_code", is_private: false, team_visibility: "full",
        } as any);
        return sessionCardFor(ctx as any, w.max, (await ctx.db.get(conv))!);
      });
      expect(JSON.stringify(card).includes(MIA)).toBe(!hide);
      expect(JSON.stringify(card)).toContain(calledByTeammate(hide));
    });
  });
}
