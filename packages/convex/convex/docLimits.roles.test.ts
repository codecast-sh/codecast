import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { computeOrgHealth } from "./orgHealth";
import { activitySince } from "./priorityPassInputs";
import { sweepGoalStalls } from "./orgGoals";
import { beginAreaHandoff } from "./orgHandoff";
import { routerRoster } from "./orgRoute";
import { roleCardOf } from "./lib/roleRouteUp";
import { CLOSED_ROLE_DOC, LIMITED_BRIEF_STATE } from "./lib/roleDocs";
import { BRIEF, settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const OTHERS: Who[] = ["member", "admin"];
const says = (value: unknown) => JSON.stringify(value ?? null).includes(SECRET);
const brief = async (w: World, who: Who, from_session?: string) => (await w.post(who, "/cli/brief/get", { role_id: w.ids.role, ...(from_session ? { from_session } : {}) })).body;
const edit = (w: World, who: Who, content: string, base?: string, from_session?: string) => w.post(who, "/cli/brief/edit", { role_id: w.ids.role, content, ...(base ? { base } : {}), ...(from_session ? { from_session } : {}) });
const docCount = (w: World) => w.t.run(async (ctx) => (await ctx.db.query("docs").collect()).length);
const limitBoth = async (w: World, confirm = false) => { await w.limit("owner", w.ids.brief, { confirm }); await w.limit("owner", w.ids.charter, { confirm }); };
const orgOf = (w: World, who: Who) => ({
  brief: () => brief(w, who),
  card: () => w.as(who).query(api.org.roleCard, { role_id: String(w.ids.role) }),
  tree: () => w.as(who).query(api.org.tree, { team_id: w.ids.team }),
  roles: () => w.as(who).query(api.org.roles, { team_id: w.ids.team }),
  health: () => w.as(who).query(api.org.health, { team_id: w.ids.team }),
  icon: () => w.as(who).query(api.roleIcons.brief, { role_id: String(w.ids.role) }),
  router: () => w.t.run(async (ctx) => routerRoster(ctx as any, w.ids[who], { team_id: w.ids.team } as any, [await ctx.db.get(w.ids.role)])),
  orgWhereCard: () => w.t.run(async (ctx) => roleCardOf(ctx as any, w.ids.role, w.ids[who])),
});

describe("a limited brief and charter on the role's surfaces", () => {
  test("the owner reads them everywhere; a member and an admin nowhere, session state line included", async () => {
    const w = await world();
    const table = async (who: Who) => {
      const out: Record<string, boolean> = {};
      for (const [name, run] of Object.entries(orgOf(w, who))) out[name] = says(await run());
      return out;
    };
    const open = await table("member");
    expect(Object.entries(open).filter(([, seen]) => !seen)).toEqual([]);
    await limitBoth(w);
    for (const who of OTHERS) expect(Object.entries(await table(who)).filter(([, seen]) => seen)).toEqual([]);
    expect(await table("owner")).toEqual(open);
    await w.limit("owner", w.ids.brief, { off: true });
    await w.limit("owner", w.ids.charter, { off: true });
    expect(await table("member")).toEqual(open);
  });

  test("a member reads neither the charter nor the plans and projects of the role that are not theirs, each by its own access", async () => {
    const w = await world();
    const kept = { user_id: w.ids.owner, team_id: w.ids.team, status: "active", source: "human", created_at: 1, updated_at: 1 };
    const scope = await w.t.run(async (ctx) => {
      const db = ctx.db as any;
      const plan = (title: string, short_id: string, workspace: string) => db.insert("plans", { ...kept, title, short_id, workspace });
      const { source: _s, ...project } = kept;
      return {
        plan_ids: [await plan("Shared plan", "pl-1", `team:${w.ids.team}`), await plan("Kept plan", "pl-2", `user:${w.ids.owner}`)],
        project_ids: [w.ids.project, await db.insert("projects", { ...project, title: "Kept project", workspace: `user:${w.ids.owner}` })],
      };
    });
    await w.patch(w.ids.role, { scope });
    const reads = async (who: Who) => {
      const { card, tree, roles, orgWhereCard } = orgOf(w, who);
      return Object.entries({ card, tree, roles, orgWhereCard }).map(async ([name, run]) => {
        const text = JSON.stringify(await run());
        return [name, { charter: text.includes(SECRET), kept: /Kept plan/.test(text) && /Kept project/.test(text), leak: /Kept/.test(text), shared: /Shared plan/.test(text) && /Pier/.test(text) }] as const;
      });
    };
    const table = async (who: Who) => Object.fromEntries(await Promise.all(await reads(who)));
    const all = (row: object) => ({ card: row, tree: row, roles: row, orgWhereCard: row });
    await limitBoth(w);
    for (const who of OTHERS) expect(await table(who)).toEqual(all({ charter: false, kept: false, leak: false, shared: true }));
    expect(await table("owner")).toEqual(all({ charter: true, kept: true, leak: true, shared: true }));
    // The charter's limit alone opens again; the plans stay their owner's.
    await w.limit("owner", w.ids.brief, { off: true });
    await w.limit("owner", w.ids.charter, { off: true });
    expect(await table("member")).toEqual(all({ charter: true, kept: false, leak: false, shared: true }));
  });

  test("someone else is told there is one they can't open: no text, length or revision, and never empty", async () => {
    const w = await world();
    await limitBoth(w);
    for (const who of OTHERS) {
      expect(await brief(w, who)).toMatchObject({
        narrative: CLOSED_ROLE_DOC.brief, brief_closed: true, brief_revision: null, brief_doc_id: w.ids.brief,
        charter: CLOSED_ROLE_DOC.charter, charter_closed: true, charter_doc_id: w.ids.charter,
      });
      const health: any = await w.as(who).query(api.org.health, { team_id: w.ids.team });
      expect(health.roles[0].area.standing_lines).toEqual([]);
    }
    const mine = await brief(w, "owner");
    expect(mine).toMatchObject({ narrative: BRIEF, brief_closed: false, charter_closed: false });
    expect(typeof mine.brief_revision).toBe("string");
  });

  test("a role with no brief says there is none, which is another answer", async () => {
    const w = await world();
    await w.patch(w.ids.role, { brief_doc_id: undefined });
    expect(await brief(w, "member")).toMatchObject({ narrative: "", brief_closed: false, brief_doc_id: null });
  });
});

describe("writing over one you can't open", () => {
  test("is refused, and makes no second document: brief, handoff and charter", async () => {
    const w = await world();
    await limitBoth(w);
    const docs = await docCount(w);
    const refused = await edit(w, "admin", "Harbor: mine now");
    expect(refused.status).not.toBe(200);
    expect(refused.body.error).toMatch(/limited to its owner.*no second brief/);
    const other = await w.t.run(async (ctx) => {
      const role = (await ctx.db.get(w.ids.role))!;
      const { _id, _creationTime, ...rest } = role as any;
      return await (ctx.db as any).insert("org_roles", { ...rest, short_id: "or-2", handle: "quay", name: "Quay", anchor_id: undefined, brief_doc_id: undefined, charter_doc_id: undefined });
    });
    const handed = await w.post("admin", "/cli/role/handoff", { from_role: String(other), receiver: "harbor", body: "the pier is yours" });
    expect(handed.body.error).toMatch(/limited to its owner/);
    const charter = await w.post("admin", "/cli/role/update", { role_id: w.ids.role, charter: "Harbor sells boats." });
    expect(charter.status).not.toBe(200);
    expect(await docCount(w)).toBe(docs);
    expect((await w.get(w.ids.brief)).content).toBe(BRIEF);
    expect(await w.get(w.ids.role)).toMatchObject({ brief_doc_id: w.ids.brief, charter_doc_id: w.ids.charter });
  });
});

describe("the role's own session", () => {
  const OWN = "sess-harbor";
  test("under the owner's account it reads and writes the brief, and its state line gets fixed words with the status", async () => {
    const w = await world();
    expect(await w.limit("owner", w.ids.brief)).toMatchObject({ changed: true, roles: [] });
    const read = await brief(w, "owner", OWN);
    expect(read.narrative).toBe(BRIEF);
    const next = BRIEF.replace("Status: working on the pier", "Status: blocked on paint");
    const saved = await edit(w, "owner", next, read.brief_revision, OWN);
    expect(saved.status).toBe(200);
    expect((await w.get(w.ids.brief)).content).toBe(next);
    expect(await w.get(w.ids.standing)).toMatchObject({ thread_state: LIMITED_BRIEF_STATE, thread_state_status: "blocked" });
    const trail = await w.t.run(async (ctx) => (await ctx.db.query("thread_state_events").collect()).map((e) => e.text));
    expect(says(trail)).toBe(false);
  });

  for (const how of ["runs", "was moved"] as const) {
    test(`that ${how} under another account is told, can't write, and no second brief is made`, async () => {
      const w = await world(how === "runs" ? { sessionRunsAs: "member" } : {});
      await limitBoth(w, true);
      if (how === "was moved") await w.patch(w.ids.standing, { user_id: w.ids.member });
      const docs = await docCount(w);
      expect(await brief(w, "member", OWN)).toMatchObject({ narrative: CLOSED_ROLE_DOC.brief, brief_closed: true });
      const refused = await edit(w, "member", "Harbor: a new one", undefined, OWN);
      expect(refused.status).not.toBe(200);
      expect(refused.body.error).toMatch(/limited to its owner/);
      expect(await docCount(w)).toBe(docs);
      const card = await w.t.run(async (ctx) => roleCardOf(ctx as any, w.ids.role, undefined, w.ids.member));
      expect(card).toMatchObject({ brief: expect.stringMatching(/can't open it\. Go on without it/), charter: expect.stringMatching(/can't open it\. Go on without it/) });
    });
  }

  test("its wake says the brief is limited and carries none of either text", async () => {
    const w = await world();
    await limitBoth(w);
    const card = await w.t.run(async (ctx) => roleCardOf(ctx as any, w.ids.role, undefined, w.ids.owner));
    expect(card).toMatchObject({ brief: expect.stringMatching(/can read it with cast brief/) });
    expect(says(card)).toBe(false);
  });
});

describe("limiting a brief its role's session would lose", () => {
  test("first writes nothing and names the role; confirmed, it goes through", async () => {
    const w = await world({ sessionRunsAs: "member" });
    const { share_token } = await w.as("owner").mutation(api.docs.generateShareLink, { id: w.ids.brief });
    const before = { doc: await w.get(w.ids.brief), role: await w.get(w.ids.role), session: await w.get(w.ids.standing) };
    expect(await w.limit("owner", w.ids.brief)).toMatchObject({ needs_confirmation: true, changed: false, limited: false, roles: [{ handle: "harbor", losing: "brief" }] });
    expect({ doc: await w.get(w.ids.brief), role: await w.get(w.ids.role), session: await w.get(w.ids.standing) }).toEqual(before);
    expect(says(await w.t.query(api.docs.getShared, { share_token }))).toBe(true);
    expect(await w.limit("owner", w.ids.charter)).toMatchObject({ needs_confirmation: true, roles: [{ losing: "charter" }] });

    expect(await w.limit("owner", w.ids.brief, { confirm: true })).toMatchObject({ changed: true, limited: true, link_off: true, roles: [{ handle: "harbor" }] });
    expect(await w.get(w.ids.brief)).toMatchObject({ workspace: `user:${w.ids.owner}`, owner_limit: { workspace: `team:${w.ids.team}` } });
    // Opening never asks.
    expect(await w.limit("owner", w.ids.brief, { off: true })).toMatchObject({ changed: true, limited: false });
  });
});

describe("what was copied out of the brief", () => {
  /** The session's earlier state lines as a pass over its runner's work reads them. */
  const trail = (w: World, who: Who) => w.t.run(async (ctx) => (await activitySince(ctx as any, w.ids[who], 0, Date.now())).pins.map((p) => p.text));

  test("the state line, its trail under another account and the goals on the role row go with the limit, and all return", async () => {
    const w = await world({ sessionRunsAs: "member" });
    const lines = [["member", `old ${SECRET}`], ["owner", `old ${SECRET}`], ["member", "Waiting on Dana for the invoice"], ["member", "Release 4 shipped"]] as const;
    await w.t.run(async (ctx) => { for (const [i, [who, text]] of lines.entries()) await ctx.db.insert("thread_state_events", { conversation_id: w.ids.standing, user_id: w.ids[who], at: i + 1, text, status: "working" } as any); });
    await w.patch(w.ids.standing, { idle_summary: `Paints the ${SECRET}` });
    const stored = () => w.t.run(async (ctx) => ({ rows: await ctx.db.query("thread_state_events").collect(), role: await ctx.db.get(w.ids.role), session: await ctx.db.get(w.ids.standing) }));
    const before = await stored();
    const was = await trail(w, "member");
    expect(was).toEqual([`old ${SECRET}`, "Waiting on Dana for the invoice", "Release 4 shipped"]);

    await w.limit("owner", w.ids.brief, { confirm: true });
    expect(await w.get(w.ids.standing)).toMatchObject({ thread_state: LIMITED_BRIEF_STATE, thread_state_status: before.session!.thread_state_status });
    expect((await w.get(w.ids.standing)).idle_summary).toBeUndefined();
    expect((await w.get(w.ids.role)).goal_first_seen).toBeUndefined();
    expect(await trail(w, "member")).toEqual(was.map(() => LIMITED_BRIEF_STATE));
    expect(await trail(w, "owner")).toEqual([`old ${SECRET}`]);
    // Nothing stored was written over.
    expect((await stored()).rows).toEqual(before.rows);
    // A line pinned since is the session's own to show.
    await w.t.run(async (ctx) => { await ctx.db.insert("thread_state_events", { conversation_id: w.ids.standing, user_id: w.ids.member, at: Date.now() + 1, text: "Sanding", status: "working" } as any); });
    await Bun.sleep(3);
    expect((await trail(w, "member")).at(-1)).toBe("Sanding");

    await w.limit("owner", w.ids.brief, { off: true });
    const after = await stored();
    expect(await trail(w, "member")).toEqual([...was, "Sanding"]);
    expect(after.role!.goal_first_seen).toEqual(before.role!.goal_first_seen);
    expect(after.session).toMatchObject({ thread_state: before.session!.thread_state, idle_summary: `Paints the ${SECRET}` });
    expect(await w.t.run((ctx) => ctx.db.query("limited_briefs").collect())).toEqual([]);
  });

  test("a state the session had pinned itself comes back word for word, and goal dates seen meanwhile stay", async () => {
    const w = await world({ sessionRunsAs: "member" });
    const [key, first] = Object.entries((await w.get(w.ids.role)).goal_first_seen as Record<string, number>)[0];
    await w.patch(w.ids.standing, { thread_state: "Waiting on Dana\nNext: the invoice", idle_summary: "Waits", message_count: 1 });
    await w.limit("owner", w.ids.brief, { confirm: true });
    expect((await w.get(w.ids.standing)).thread_state).toBe(LIMITED_BRIEF_STATE);
    await w.patch(w.ids.role, { goal_first_seen: { [key]: first + 9, other: 5 } });
    await w.patch(w.ids.standing, { message_count: 2 });
    await w.limit("owner", w.ids.brief, { off: true });
    const session = await w.get(w.ids.standing);
    expect(session.thread_state).toBe("Waiting on Dana\nNext: the invoice");
    // What a model said of it before the newer message is out of date.
    expect(session.idle_summary).toBeUndefined();
    expect((await w.get(w.ids.role)).goal_first_seen).toEqual({ [key]: first, other: 5 });
  });

  test("the trail stays closed when the role runs from another brief meanwhile, and opens with the first one", async () => {
    const w = await world({ sessionRunsAs: "member" });
    await w.t.run(async (ctx) => { await ctx.db.insert("thread_state_events", { conversation_id: w.ids.standing, user_id: w.ids.member, at: 1, text: `old ${SECRET}`, status: "working" } as any); });
    await w.limit("owner", w.ids.brief, { confirm: true });
    await w.patch(w.ids.role, { brief_doc_id: w.ids.note });
    expect(await trail(w, "member")).toEqual([LIMITED_BRIEF_STATE]);
    await w.limit("owner", w.ids.brief, { off: true });
    expect(await trail(w, "member")).toEqual([`old ${SECRET}`]);
  });

  test("words the session pinned itself meanwhile stay when it is opened", async () => {
    const w = await world();
    await w.limit("owner", w.ids.brief);
    await w.patch(w.ids.standing, { thread_state: "Sanding the deck" });
    await w.limit("owner", w.ids.brief, { off: true });
    expect((await w.get(w.ids.standing)).thread_state).toBe("Sanding the deck");
  });

  test("the org log shows a fixed line for a charter limited since, and gets no text of an edit made meanwhile", async () => {
    const w = await world();
    const update = (charter: string) => w.as("owner").mutation(api.orgRoles.update, { role_id: String(w.ids.role), charter });
    const log = async (who: Who) => {
      const { entries }: any = await w.as(who).query(api.orgChanges.list, { team_id: w.ids.team });
      return [entries, ...(await Promise.all(entries.map((e: any) => w.as(who).query(api.orgChanges.get, { batch: e._id }))))];
    };
    await update(`Harbor guards the ${SECRET}.`);
    expect(says(await log("member"))).toBe(true);
    await w.limit("owner", w.ids.charter);
    expect(says(await log("member"))).toBe(false);
    expect(JSON.stringify(await log("member"))).toContain(CLOSED_ROLE_DOC.charter);
    expect(says(await log("owner"))).toBe(true);
    // An edit that also moves something the log keeps, so a row is written.
    await w.as("owner").mutation(api.orgRoles.update, { role_id: String(w.ids.role), charter: `Harbor hides the later ${SECRET}.`, name: "Harbor two" });
    const stored = await w.t.run(async (ctx) => JSON.stringify(await ctx.db.query("org_changes").collect()));
    expect(stored).toContain("Harbor two");
    expect(stored).not.toContain("hides the later");
  });
});

describe("reads with no person asking", () => {
  test("the goal sweep, the health pass get nothing from a limited brief", async () => {
    const w = await world();
    await w.patch(w.ids.role, { reports_user_ids: [w.ids.member] });
    const passes = () => w.t.run(async (ctx) => {
      await (ctx.db as any).patch(w.ids.role, { goal_first_seen: undefined });
      await sweepGoalStalls(ctx as any, Date.now());
      const seen = !!Object.keys((await ctx.db.get(w.ids.role))!.goal_first_seen ?? {}).length;
      const health: any = await computeOrgHealth(ctx as any, w.ids.owner, w.ids.team, Date.now(), { for_others: true });
      return { goals: seen, health: says(health.roles.map((r: any) => r.area.standing_lines)) };
    });
    const open = await passes();
    expect(open).toEqual({ goals: true, health: true });
    await w.limit("owner", w.ids.brief);
    expect(await passes()).toEqual({ goals: false, health: false });
  });

  test("moving its area copies no line into another role's brief", async () => {
    for (const limited of [false, true]) {
      const w = await world();
      const to = await w.t.run(async (ctx) => {
        const db = ctx.db as any;
        await db.patch(w.ids.role, { scope: { project_ids: [w.ids.project], plan_ids: [] } });
        const { _id, _creationTime, ...rest } = (await db.get(w.ids.role))!;
        return await db.insert("org_roles", { ...rest, short_id: "or-2", handle: "quay", name: "Quay", anchor_id: undefined, brief_doc_id: undefined, charter_doc_id: undefined });
      });
      if (limited) await w.limit("owner", w.ids.brief);
      await w.t.run(async (ctx) => {
        const [from, receiver] = [await ctx.db.get(w.ids.role), await ctx.db.get(to)];
        await beginAreaHandoff(ctx as any, w.ids.owner, from, [{ project_id: String(w.ids.project), from, to: receiver } as any], "scope");
      });
      const got: any = await w.get(to as any);
      expect(got.succeeded).toHaveLength(1);
      expect(got.succeeded[0].lines).toBe(limited ? 0 : 1);
      expect(got.brief_doc_id ? says(await w.get(got.brief_doc_id)) : false).toBe(!limited);
    }
  });
});
