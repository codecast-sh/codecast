// #602 surfaces, team roster and admin page: a member's address reads as before while shown, a hidden one reaches
// only the person and, on the team page alone, an admin of the team.
import { describe, expect, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { MIA, calledByTeammate, hideWorld, shownToTeammate } from "./hideEmail.testkit";

const roster = async (w: Awaited<ReturnType<typeof hideWorld>>, as: any) =>
  (await as.query(api.teams.getTeamMembers, { team_id: w.team })) as any[];

for (const hide of [false, true]) {
  describe(`team roster and admin page, the address ${hide ? "hidden" : "shown"}`, () => {
    test("the roster gives a teammate her address only while it is shown, and always her name", async () => {
      const w = await hideWorld(hide);
      const mia = (await roster(w, w.as(w.max))).find((m) => String(m._id) === String(w.mia));
      expect(mia.email ?? null).toBe(shownToTeammate(hide));
      expect(mia.display_name).toBe(calledByTeammate(hide));
      // A member with a name carries no extra label.
      expect((await roster(w, w.as(w.max))).find((m) => String(m._id) === String(w.ada)).display_name).toBeUndefined();
      expect(JSON.stringify(await roster(w, w.as(w.max))).includes(MIA)).toBe(!hide);
    });

    test("an admin reads no hidden address from the roster, the page for pickers and chat", async () => {
      const w = await hideWorld(hide);
      const mia = (await roster(w, w.as(w.ada))).find((m) => String(m._id) === String(w.mia));
      expect(mia.email ?? null).toBe(shownToTeammate(hide));
    });

    test("she reads her own address on the roster, and a stranger gets no roster", async () => {
      const w = await hideWorld(hide);
      expect((await roster(w, w.as(w.mia))).find((m) => String(m._id) === String(w.mia)).email).toBe(MIA);
      expect(await roster(w, w.as(w.out))).toEqual([]);
    });

    test("the team page reads every address for an admin, and the ones not hidden for a member", async () => {
      const w = await hideWorld(hide);
      const page = async (u: any) => (await w.as(u).query(api.teamDiscovery.teamPageEmails, { team_id: w.team })) as any[];
      const byId = (rows: any[]) => Object.fromEntries(rows.map((r) => [String(r.user_id), r.email]));
      expect(byId(await page(w.ada))[String(w.mia)]).toBe(MIA);
      expect(byId(await page(w.max))[String(w.mia)]).toBe(shownToTeammate(hide) ?? undefined);
      expect(byId(await page(w.max))[String(w.ada)]).toBe("ada.admin@example.dev");
      expect(await page(w.out)).toEqual([]);
    });

    test("the join request list shows an admin no address a person hides", async () => {
      const w = await hideWorld(hide);
      await w.t.run((ctx) => ctx.db.insert("team_join_requests", { team_id: w.team, user_id: w.mia, status: "pending", created_at: 1 } as any));
      const rows = (await w.as(w.ada).query(api.teamDiscovery.pendingRequests, { team_id: w.team })) as any[];
      expect(rows).toHaveLength(1);
      expect(rows[0].email ?? null).toBe(shownToTeammate(hide));
      expect(rows[0].display_name).toBe(calledByTeammate(hide));
    });

    test("the managed devices overview shows an admin no address a person hides", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        const token = await ctx.db.insert("team_enrollment_tokens", { team_id: w.team, name: "t", prefix: "p", token_hash: "h", created_by: w.ada, created_at: 1 } as any);
        await ctx.db.insert("device_enrollments", { team_id: w.team, token_id: token, device_id: "d1", email: MIA, status: "active", user_id: w.mia, created_at: 1 } as any);
      });
      const overview: any = await w.as(w.ada).query(api.managedDevices.adminOverview, { team_id: w.team });
      expect(overview.devices[0].email).toBe(shownToTeammate(hide));
      expect(JSON.stringify(overview).includes(MIA)).toBe(!hide);
    });

    test("the activity feed and the access log name an actor as a teammate may read them", async () => {
      const w = await hideWorld(hide);
      await w.t.run(async (ctx) => {
        await ctx.db.insert("team_activity_events", { team_id: w.team, actor_user_id: w.mia, event_type: "member_joined", title: "x", timestamp: 5 } as any);
        await ctx.db.insert("access_log", { team_id: w.team, actor_user_id: w.mia, action: "open", object_table: "conversations", object_id: "c1", client: "web", at: 5, repeat_key: "k" } as any);
      });
      const feed: any = await w.as(w.max).query(api.teamActivity.getTeamActivityFeed, { team_id: w.team });
      expect(feed.events[0].actor.email ?? null).toBe(shownToTeammate(hide));
      expect(feed.events[0].actor.display_name).toBe(calledByTeammate(hide));
      const log: any = await w.as(w.ada).query(api.accessLog.listForTeam, { team_id: w.team, paginationOpts: { numItems: 10, cursor: null } });
      expect(log.page[0].actor).toBe(calledByTeammate(hide));
      expect(log.page[0].actor_email).toBe(shownToTeammate(hide));
    });
  });
}
