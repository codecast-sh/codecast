import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api } from "./_generated/api";
import { patchConversationVisibility } from "./lib/conversationVisibility";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

const OTHERS: Who[] = ["member", "admin"];
const says = (value: unknown) => JSON.stringify(value ?? null).includes(SECRET);

describe("limiting a doc to its owner", () => {
  test("writes the owner's key, keeps the one it had, and opening gives workspace and readers back", async () => {
    const w = await world();
    await w.patch(w.ids.note, { readers: [w.ids.member] });
    const before = await w.get(w.ids.note);
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ limited: true, changed: true, roles: [] });
    const limited = await w.get(w.ids.note);
    expect(limited).toMatchObject({ workspace: `user:${w.ids.owner}`, team_id: w.ids.team, owner_limit: { workspace: `team:${w.ids.team}`, readers: [w.ids.member] } });
    expect(limited.readers).toBeUndefined();
    expect(await w.limit("owner", w.ids.note, { off: true })).toMatchObject({ limited: false, changed: true, opened_for: "team" });
    expect(await w.get(w.ids.note)).toEqual(before);
  });

  test("only the owner may, in either direction: a member and an admin are refused", async () => {
    const w = await world();
    for (const who of OTHERS) await expect(w.limit(who, w.ids.note)).rejects.toThrow(/owner/i);
    await w.limit("owner", w.ids.note);
    for (const who of OTHERS) await expect(w.limit(who, w.ids.note, { off: true })).rejects.toThrow(/not found/i);
    expect((await w.get(w.ids.note)).workspace).toBe(`user:${w.ids.owner}`);
  });

  test("the command's route runs as the token's account", async () => {
    const w = await world();
    expect((await w.post("member", "/cli/docs/limit", { id: w.ids.note })).status).not.toBe(200);
    expect((await w.post("owner", "/cli/docs/limit", { id: w.ids.note })).body).toMatchObject({ limited: true, changed: true });
    expect((await w.post("owner", "/cli/docs/limit", { id: w.ids.note, off: true })).body).toMatchObject({ limited: false, changed: true });
  });

  test("twice, or opening one that is open, changes nothing and says so", async () => {
    const w = await world();
    expect(await w.limit("owner", w.ids.note, { off: true })).toMatchObject({ limited: false, changed: false });
    await w.limit("owner", w.ids.note);
    const once = await w.get(w.ids.note);
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ limited: true, changed: false });
    expect(await w.get(w.ids.note)).toEqual(once);
  });

  test("a doc that is its owner's alone already takes the limit too, and says it was", async () => {
    const w = await world();
    await w.patch(w.ids.note, { workspace: `user:${w.ids.owner}`, team_id: undefined });
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ changed: true, was_personal: true });
    expect(await w.limit("owner", w.ids.note, { off: true })).toMatchObject({ opened_for: "personal" });
    expect((await w.get(w.ids.note)).workspace).toBe(`user:${w.ids.owner}`);
  });
});

describe("the share link", () => {
  test("goes off, no new one is made while limited, and opening does not bring it back", async () => {
    const w = await world();
    const { share_token } = await w.as("owner").mutation(api.docs.generateShareLink, { id: w.ids.note });
    expect(says(await w.t.query(api.docs.getShared, { share_token }))).toBe(true);
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ link_off: true });
    expect(await w.t.query(api.docs.getShared, { share_token })).toBeNull();
    await expect(w.as("owner").mutation(api.docs.generateShareLink, { id: w.ids.note })).rejects.toThrow(/limited to its owner/);
    await w.limit("owner", w.ids.note, { off: true });
    expect((await w.get(w.ids.note)).share_token).toBeUndefined();
    expect(await w.t.query(api.docs.getShared, { share_token })).toBeNull();
  });

  test("a plan of the owner's own whose public page shows the doc loses its link too, and gets none meanwhile", async () => {
    const w = await world();
    const token = crypto.randomUUID();
    await w.t.run(async (ctx) => await (ctx.db as any).insert("plans", { user_id: w.ids.owner, workspace: `user:${w.ids.owner}`, short_id: "pl-1", title: "Pier", status: "active", source: "human", doc_id: w.ids.note, share_token: token, created_at: 1, updated_at: 1 }));
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ plan_link_off: "pl-1" });
    expect(await w.t.query(api.plans.getShared, { share_token: token })).toBeNull();
    await expect(w.as("owner").mutation(api.plans.generateShareLink, { short_id: "pl-1" })).rejects.toThrow(/limited to its owner/);
  });
});

describe("a linked session that changes who sees it", () => {
  const setPrivate = (w: World, is_private: boolean) => w.t.run(async (ctx) => {
    const conv = (await ctx.db.get(w.ids.conv))!;
    await patchConversationVisibility(ctx as any, conv, is_private ? { is_private: true, auto_shared: undefined, team_visibility: "private" } as any : { is_private: false, auto_shared: true, team_visibility: "full" } as any);
  });
  const own = (w: World) => `user:${w.ids.owner}`;
  const team = (w: World) => `team:${w.ids.team}`;

  test("goes private: the doc stays limited, and opens to its owner alone", async () => {
    const w = await world({ linked: true });
    await w.limit("owner", w.ids.note);
    await setPrivate(w, true);
    expect(await w.get(w.ids.note)).toMatchObject({ workspace: own(w), owner_limit: { workspace: own(w) } });
    await w.limit("owner", w.ids.note, { off: true });
    const opened = await w.get(w.ids.note);
    expect(opened.workspace).toBe(own(w));
    expect(opened.owner_limit).toBeUndefined();
  });

  test("goes to the team: the doc stays limited, and opens to the team", async () => {
    const w = await world({ linked: true });
    await setPrivate(w, true);
    expect((await w.get(w.ids.note)).workspace).toBe(own(w));
    expect(await w.limit("owner", w.ids.note)).toMatchObject({ was_personal: true });
    await setPrivate(w, false);
    expect(await w.get(w.ids.note)).toMatchObject({ workspace: own(w), owner_limit: { workspace: team(w) } });
    expect(await w.as("member").query(api.docs.webGet, { id: w.ids.note })).toBeNull();
    await w.limit("owner", w.ids.note, { off: true });
    expect((await w.get(w.ids.note)).workspace).toBe(team(w));
    expect(says(await w.as("member").query(api.docs.webGet, { id: w.ids.note }))).toBe(true);
  });

  test("the workspace sweep leaves a limit alone, reports none, and repairs the kept key", async () => {
    const { internal } = await import("./_generated/api");
    const w = await world({ linked: true });
    await w.limit("owner", w.ids.note);
    expect((await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true })).findings).toEqual([]);
    expect(await w.get(w.ids.note)).toMatchObject({ workspace: own(w), owner_limit: { workspace: team(w) } });
    await w.patch(w.ids.note, { owner_limit: { workspace: own(w) } });
    expect((await w.t.mutation(internal.teamScopeSweep.sweepPage, { table: "docs", apply: true })).findings).toHaveLength(1);
    expect(await w.get(w.ids.note)).toMatchObject({ workspace: own(w), owner_limit: { workspace: team(w) } });
  });
});

describe("who can read a limited doc", () => {
  const collab = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `The ${SECRET} note` }] }] });
  /** Every door a person reads a doc through, each as what comes back for `who`. */
  const doors = (w: World, who: Who): Record<string, () => Promise<unknown>> => {
    const q = w.as(who);
    const id = w.ids.note;
    return {
      webGet: () => q.query(api.docs.webGet, { id }),
      webGetBodies: () => q.query(api.docs.webGetBodies, { ids: [id] }),
      cliGet: () => w.post(who, "/cli/docs/get", { id }),
      snapshot: () => q.query(api.docSync.getSnapshot, { id }),
      olderSnapshot: () => q.query(api.docSync.getSnapshot, { id, version: 1 }),
      steps: () => q.query(api.docSync.getSteps, { id, version: 1 }),
      expandMentions: () => q.query(api.docs.expandMentions, { mentions: [{ type: "doc", id }] }),
    };
  };
  const reads = async (run: () => Promise<unknown>) => { try { return says(await run()); } catch { return false; } };
  const TITLE = "Harbor note";
  const lists = (w: World, who: Who): Record<string, () => Promise<unknown>> => ({
    webList: () => w.as(who).query(api.docs.webListPaginated, { workspace: "team", team_id: w.ids.team, paginationOpts: { numItems: 50, cursor: null } } as any),
    webGetByIds: () => w.as(who).query(api.docs.webGetByIds, { ids: [w.ids.note] }),
    cliSearch: () => w.post(who, "/cli/docs/search", { query: "Harbor note" }),
    cliList: () => w.post(who, "/cli/docs/list", { project_id: w.ids.project }),
    mentionList: () => w.as(who).query(api.docs.webMentionList, { workspace: "all" }),
    mentionSearch: () => w.as(who).query(api.docs.mentionSearch, { query: "Harbor note", types: ["doc"], teamId: String(w.ids.team) }),
  });
  const names = async (run: () => Promise<unknown>) => { try { return JSON.stringify(await run()).includes(TITLE); } catch { return false; } };

  test("the owner can through every door, a member and an admin through none, and both again once it is opened", async () => {
    const w = await world();
    await w.as("owner").mutation(api.docSync.submitSnapshot, { id: w.ids.note, version: 1, content: collab });
    await w.as("owner").mutation(api.docSync.submitSteps, { id: w.ids.note, version: 1, clientId: "tab", steps: [JSON.stringify({ text: SECRET })] });
    const table = async (who: Who) => {
      const out: Record<string, boolean> = {};
      for (const [name, run] of Object.entries(doors(w, who))) out[name] = await reads(run);
      for (const [name, run] of Object.entries(lists(w, who))) out[name] = await names(run);
      return out;
    };
    const all = await table("member");
    // Every door shows it to the member while it is the team's, so a "false" below is the limit's doing.
    expect(Object.entries(all).filter(([, open]) => !open)).toEqual([]);
    await w.limit("owner", w.ids.note);
    for (const who of OTHERS) expect(Object.entries(await table(who)).filter(([, open]) => open)).toEqual([]);
    const mine = await table("owner");
    delete (mine as any).webList; // the team's list: a doc its owner alone reads is on their personal one
    expect(Object.entries(mine).filter(([, open]) => !open)).toEqual([]);
    await w.limit("owner", w.ids.note, { off: true });
    expect(await table("member")).toEqual(all);
  });

  test("a reader named on it can't open it either, and can again afterwards", async () => {
    const w = await world();
    await w.patch(w.ids.note, { workspace: `user:${w.ids.owner}`, readers: [w.ids.member] });
    const seen = () => w.as("member").query(api.docs.webGet, { id: w.ids.note });
    expect(says(await seen())).toBe(true);
    await w.limit("owner", w.ids.note);
    expect(await seen()).toBeNull();
    await w.limit("owner", w.ids.note, { off: true });
    expect(says(await seen())).toBe(true);
  });

  test("nobody else writes to it, comments on it or shows up in it", async () => {
    const w = await world();
    await w.limit("owner", w.ids.note);
    for (const who of OTHERS) {
      expect((await w.post(who, "/cli/docs/update", { id: w.ids.note, content: "over it", force: true })).status).not.toBe(200);
      expect((await w.post(who, "/cli/docs/patch", { id: w.ids.note, old_string: "The", new_string: "A" })).status).not.toBe(200);
      expect((await w.post(who, "/cli/docs/comment", { id: w.ids.note, content: "hello" })).status).not.toBe(200);
      await expect(w.as(who).mutation(api.docSync.updatePresence, { doc_id: w.ids.note })).rejects.toThrow(/not found/i);
    }
    await w.as("owner").mutation(api.docSync.updatePresence, { doc_id: w.ids.note });
    expect((await w.get(w.ids.note)).content).toBe(`The ${SECRET} note`);
  });
});
