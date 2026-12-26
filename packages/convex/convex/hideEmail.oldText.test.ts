// Text written before a person hid her address, read after: a task comment, a project update and the lines of a plan, each stored
// under her full address, the part before the @ and a name she chose, read by a teammate, by a former member who still may read the
// row (it sits in their own workspace), by the person and by an admin, with her hidden and not. A person who hides nothing keeps the
// name they had when they wrote. A comment and an update name their author from the account, a plan line (no user id) from the
// addresses of the people who hide.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { hashToken } from "./apiTokens";
import { hideWorld, MIA } from "./hideEmail.testkit";
import { OLD_AUTHORS } from "./hideEmail.oldText.testkit";

setDefaultTimeout(60_000);
const LEAK = /mia\.cole/i;
const WRITTEN = [...OLD_AUTHORS] as string[];

type Who = "teammate" | "former" | "person" | "admin";
const WHOS: Who[] = ["teammate", "former", "person", "admin"];

async function world(hide: boolean) {
  const w = await hideWorld(false);
  const former = await w.t.run((ctx: any) => ctx.db.insert("users", { name: "Fay", email: "fay.former@example.dev" }));
  const tokens: Record<string, string> = {};
  const rows = await w.t.run(async (ctx: any) => {
    await ctx.db.patch(w.mia, { name: "Mia" });
    for (const [who, id] of [["teammate", w.max], ["former", former], ["person", w.mia], ["admin", w.ada]] as const) {
      tokens[who] = `tok-${who}`.padEnd(64, "t");
      await ctx.db.insert("api_tokens", { user_id: id, token_hash: await hashToken(tokens[who]), name: "cli", created_at: 1, last_used_at: 1 } as any);
    }
    const at = 1_000;
    const build = async (owner: any, tag: string) => {
      const scope = owner === former ? { team_id: w.team, workspace: `user:${former}` } : { team_id: w.team, workspace: `team:${w.team}` };
      const project = await ctx.db.insert("projects", { ...scope, user_id: owner, title: "P", short_id: `pr-${tag}`, status: "active", created_at: 1, updated_at: 1 });
      const task = await ctx.db.insert("tasks", { ...scope, project_id: project, user_id: owner, creator_user_id: owner, title: "T", short_id: `ta-${tag}`, task_type: "task", priority: "medium", source: "human", status: "open", created_at: 1, updated_at: 1 });
      const plan = await ctx.db.insert("plans", { ...scope, project_id: project, user_id: owner, short_id: `pl-${tag}`, title: "Pl", status: "active", source: "human", task_ids: [], created_at: 1, updated_at: 1, share_token: `tok-0001-plan-${tag}`,
        entries: WRITTEN.map((author, i) => ({ type: "note", timestamp: at + i, content: `line ${i}`, author })) });
      for (const [i, author] of WRITTEN.entries()) {
        await ctx.db.insert("task_comments", { task_id: task, author, author_user_id: w.mia, text: `c${i}`, comment_type: "note", created_at: at + i });
        const update = await ctx.db.insert("project_updates", { project_id: project, user_id: w.mia, author, author_user_id: w.mia, author_kind: "user", kind: "update", body: `u${i}`, created_at: at + i, updated_at: at + i });
        await ctx.db.insert("project_update_comments", { update_id: update, project_id: project, author, author_user_id: w.mia, author_kind: "user", text: `r${i}`, created_at: at + i });
      }
      return { task, project, plan, tag };
    };
    return { team: await build(w.ada, "t"), mine: await build(former, "f") };
  });
  if (hide) await w.as(w.mia).mutation(api.users.updatePrivacySettings, { hide_email: true });
  const call = (who: Who, fn: any, args: any) => {
    const id = { teammate: w.max, former, person: w.mia, admin: w.ada }[who];
    return w.as(id).query(fn, args);
  };
  const apiCall = (who: Who, fn: any, args: any) => w.t.query(fn, { api_token: tokens[who], ...args });
  return { ...w, former, rows, call, apiCall };
}

const authorsOf = (list: any[], key = "author") => list.map((x) => x[key]);
const everyone = (hide: boolean) => (hide ? ["Mia", "Mia", "Mia"] : WRITTEN);

for (const hide of [true, false]) {
  describe(hide ? "she hides her address" : "she hides nothing", () => {
    for (const who of WHOS) {
      const row = (r: any) => (who === "former" ? r.mine : r.team);

      test(`${who} reads a task comment by its account`, async () => {
        const w = await world(hide);
        const r = row(w.rows);
        const web: any = await w.call(who, api.tasks.webGet, { short_id: `ta-${r.tag}` });
        expect(authorsOf(web.comments)).toEqual(everyone(hide));
        const cli: any = await w.apiCall(who, api.tasks.get, { short_id: `ta-${r.tag}` });
        expect(authorsOf(cli.comments)).toEqual(everyone(hide));
        const byIds: any[] = (await w.call(who, api.tasks.webGetByIds, { ids: [String(r.task)] })).items;
        expect(authorsOf(byIds[0].comments)).toEqual(everyone(hide));
        if (hide) for (const a of [web, cli, byIds]) expect(JSON.stringify(a)).not.toMatch(LEAK);
      });

      test(`${who} reads a project update and its comments by their account`, async () => {
        const w = await world(hide);
        const r = row(w.rows);
        const web: any[] = await w.call(who, api.projectUpdates.webList, { project_id: r.project });
        const cli: any[] = await w.apiCall(who, api.projectUpdates.listUpdates, { id: r.project });
        for (const list of [web, cli]) {
          const byBody = [...list].sort((a, b) => (a.body < b.body ? -1 : 1));
          expect(authorsOf(byBody)).toEqual(everyone(hide));
          expect(byBody.map((u) => u.comments[0].author)).toEqual(everyone(hide));
        }
        const feeds = [await w.call(who, api.projectUpdates.webTimeline, { project_id: r.project }), await w.apiCall(who, api.projectUpdates.timeline, { id: r.project })] as any[][];
        for (const feed of feeds) {
          // Each of the three kinds of old text is in the feed three times, under the stored name or the name now.
          for (const type of ["update_posted", "update_comment", "task_comment", "plan_entry"]) {
            expect(feed.filter((e) => e.type === type).map((e) => e.actor).sort()).toEqual([...everyone(hide)].sort());
          }
        }
      });

      test(`${who} reads the lines of a plan by the addresses of the people who hide`, async () => {
        const w = await world(hide);
        const r = row(w.rows);
        const web: any = await w.call(who, api.plans.webGet, { short_id: `pl-${r.tag}` });
        const cli: any = await w.apiCall(who, api.plans.get, { short_id: `pl-${r.tag}` });
        const byIds: any[] = await w.call(who, api.plans.webGetByIds, { ids: [String(r.plan)] });
        for (const lines of [web.comments, web.entries, cli.comments, cli.entries, byIds[0].entries]) expect(authorsOf(lines)).toEqual(everyone(hide));
        if (hide) for (const a of [web, cli, byIds]) expect(JSON.stringify(a)).not.toMatch(LEAK);
      });
    }

    test("a plan read through its share link names no hider's address", async () => {
      const w = await world(hide);
      for (const tag of ["t", "f"]) {
        const shared: any = await w.t.query(api.plans.getShared, { share_token: `tok-0001-plan-${tag}` });
        // Nobody is proved on the link: an @ is never shown, and a part before it is named as the person's name when it is one's.
        expect(authorsOf(shared.comments)).toEqual(hide ? ["Mia", "Mia", "Mia"] : ["A teammate", "mia.cole", "Mia"]);
      }
    });
  });
}

describe("a comment is stored under the neutral word", () => {
  test("it is named from the account whatever the setting, and a hider's own name wins", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: w.rows.team.task, author: "unknown", author_user_id: w.mia, text: "later", comment_type: "note", created_at: 5_000 }); });
    const web: any = await w.call("teammate", api.tasks.webGet, { short_id: "ta-t" });
    expect(authorsOf(web.comments).at(-1)).toBe("Mia");
  });
});

describe("a person who hides nothing but showed no name", () => {
  test("a comment stored under the neutral word is named from the account", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: w.rows.team.task, author: "unknown", author_user_id: w.cat, text: "later", comment_type: "note", created_at: 5_000 }); });
    const web: any = await w.call("teammate", api.tasks.webGet, { short_id: "ta-t" });
    expect(authorsOf(web.comments).at(-1)).toBe("catgh");
  });

  test("a comment stored under a name of theirs keeps it", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => { await ctx.db.insert("task_comments", { task_id: w.rows.team.task, author: "Old Cat", author_user_id: w.cat, text: "later", comment_type: "note", created_at: 5_000 }); });
    await w.t.run((ctx: any) => ctx.db.patch(w.cat, { hide_email: undefined }));
    const web: any = await w.call("teammate", api.tasks.webGet, { short_id: "ta-t" });
    expect(authorsOf(web.comments).at(-1)).toBe("Old Cat");
  });
});

describe("a name that is no address of a hider", () => {
  test("a teammate who hides nothing is read as written, whatever its shape", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => {
      await ctx.db.patch(w.rows.team.plan, { entries: [
        { type: "note", timestamp: 1, content: "a", author: "max.viewer@example.dev" },
        { type: "note", timestamp: 2, content: "b", author: "max.viewer" },
        { type: "note", timestamp: 3, content: "c", author: "Mia Cole" },
        { type: "note", timestamp: 4, content: "d", author: "role-planner" },
      ] });
    });
    const web: any = await w.call("teammate", api.plans.webGet, { short_id: "pl-t" });
    expect(authorsOf(web.entries)).toEqual(["max.viewer@example.dev", "max.viewer", "Mia Cole", "role-planner"]);
  });

  test("an address of a former member who hides it, in a line of a team plan, reads as the neutral word", async () => {
    const w = await world(true);
    await w.t.run(async (ctx: any) => {
      await ctx.db.insert("users", { name: "Gone", email: "gone.hider@example.dev", hide_email: true });
      await ctx.db.patch(w.rows.team.plan, { entries: [{ type: "note", timestamp: 1, content: "a", author: "gone.hider@example.dev" }] });
    });
    const web: any = await w.call("teammate", api.plans.webGet, { short_id: "pl-t" });
    expect(authorsOf(web.entries)).toEqual(["Teammate"]);
  });

  test("a hider with no name of her own is the neutral word to a teammate", async () => {
    const w = await world(true);
    await w.t.run((ctx: any) => ctx.db.patch(w.mia, { name: undefined }));
    const web: any = await w.call("teammate", api.tasks.webGet, { short_id: "ta-t" });
    expect(authorsOf(web.comments)).toEqual(["Teammate", "Teammate", "Mia"]); // the last is a name she chose, not an address
  });
});
