// #602 surfaces, owners, pickers and the name helpers: a teammate's address reads as before while shown, and a
// hidden one reaches only the person. Run once with the address shown and once hidden.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { MIA, calledByTeammate, hideWorld, shownToTeammate } from "./hideEmail.testkit";
import { ownerCandidatesFor, resolveOwnerRef } from "./lib/ownersChange";
import { displayName } from "./lib/displayNames";
import { teamViewer } from "./lib/personNaming";
import { personName } from "./lib/sessionTell";

for (const hide of [false, true]) {
  describe(`owners, pickers and name helpers, the address ${hide ? "hidden" : "shown"}`, () => {
    test("the owner picker lists a teammate with her address only while it is shown", async () => {
      const w = await hideWorld(hide);
      const rows = await w.t.run((ctx) => ownerCandidatesFor(ctx, w.max, { team_id: w.team }));
      const mia = rows.find((r) => r._id === String(w.mia))!;
      expect(mia.email).toBe(shownToTeammate(hide));
      expect(mia.display_name).toBe(calledByTeammate(hide));
      expect(rows.find((r) => r._id === String(w.ada))!.display_name).toBeUndefined();
      expect(JSON.stringify(rows).includes(MIA)).toBe(!hide);
    });

    test("she reads her own address in the picker", async () => {
      const w = await hideWorld(hide);
      const rows = await w.t.run((ctx) => ownerCandidatesFor(ctx, w.mia, { team_id: w.team }));
      expect(rows.find((r) => r._id === String(w.mia))!.email).toBe(MIA);
    });

    test("an owner ref finds her by the whole address, and by a part of it only while it is shown", async () => {
      const w = await hideWorld(hide);
      const find = (ref: string) => w.t.run((ctx) => resolveOwnerRef(ctx, w.max, { team_id: w.team, short_id: "abc1234", _id: "c1" }, ref));
      expect(String((await find(MIA))._id)).toBe(String(w.mia));
      if (hide) await expect(find("mia.co")).rejects.toThrow(/No team member found/);
      else expect(String((await find("mia.co"))._id)).toBe(String(w.mia));
    });

    test("the mention search gives a nameless teammate's address as a hint only while it is shown", async () => {
      const w = await hideWorld(hide);
      const rows = (await w.as(w.max).query(api.docs.mentionSearch, { query: "", types: ["person"], teamId: w.team as any, limit: 20 })) as any[];
      const mia = rows.find((r) => r.id === String(w.mia));
      expect(mia?.sublabel).toBe(shownToTeammate(hide) ?? undefined);
      expect(JSON.stringify(rows).includes(MIA)).toBe(!hide);
    });

    test("the name helpers give a teammate's address only to a viewer on her team, and a label with no viewer never does for a person who hides it", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const mia = (await ctx.db.get(w.mia)) as any;
        expect(displayName(mia, await teamViewer(ctx, w.max, w.team))).toBe(calledByTeammate(hide));
        expect(displayName(mia)).toBe(hide ? "Teammate" : MIA); // text stored for nobody in particular: as before for a person who hides nothing
        expect(displayName(mia, await teamViewer(ctx, w.out, w.team))).toBe("Teammate");
        expect(displayName(mia, { userId: w.out })).toBe("Teammate");
      });
    });

    test("the Slack people list keeps a hidden address off the row of the teammate it is linked to", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        await ctx.db.insert("slack_installations", { workspace_id: "W1", bot_user_id: "B1", bot_token: "t", team_id: w.team, installed_by_user_id: w.ada, created_at: 1, updated_at: 1 } as any);
        await ctx.db.insert("slack_users", { workspace_id: "W1", slack_user_id: "UMIA", name: "mia", email: MIA, codecast_user_id: w.mia, mapped_by: "email", fetched_at: 1 } as any);
      });
      const out: any = await w.as(w.max).query(api.slackSync.listSlackPeople, { team_id: w.team });
      expect(out.people[0].email).toBe(shownToTeammate(hide));
      expect(out.people[0].codecast_user_name).toBe(calledByTeammate(hide));
      const mine: any = await w.as(w.mia).query(api.slackSync.listSlackPeople, { team_id: w.team });
      expect(mine.people[0].email).toBe(MIA);
    });

    test("the chat people list gives a hider a handle from her name and her id, never from the part of her address before the @", async () => {
      const w = await hideWorld(hide);
      const dev = await w.t.run(async (ctx) => {
        await ctx.db.patch(w.team, { features: { chat: true } } as any);
        const id = await ctx.db.insert("users", { name: "Dev", email: "devin@example.dev", ...(hide ? { hide_email: true } : {}) } as any);
        await ctx.db.insert("team_memberships", { user_id: id, team_id: w.team, role: "member", joined_at: 1, visibility: "full" } as any);
        return id;
      });
      const out: any = await w.as(w.max).query(api.chat.listPeople, { team_id: w.team });
      const byId = (id: any) => out.people.find((p: any) => String(p._id) === String(id));
      expect(byId(dev).handle).toBe(hide ? `dev-${String(dev).replace(/[^a-z0-9]/gi, "").slice(-6).toLowerCase()}` : "devin");
      expect(byId(w.cat).handle).toBe("catgh");
      expect(byId(w.mia).name).toBe(calledByTeammate(hide));
    });

    test("a label stored on a row never holds the address of a person who hides it, and reads as before for one who does not", () => {
      expect(personName({ email: MIA, ...(hide ? { hide_email: true } : {}) })).toBe(hide ? "Teammate" : MIA);
      expect(personName({ name: "Mia", email: MIA })).toBe("Mia");
      expect(personName({ github_username: "miagh", email: MIA })).toBe("miagh");
    });
  });
}
