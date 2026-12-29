import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { api, internal } from "./_generated/api";
import { grantRoomBoard } from "./callStage";
import { settleWorlds, SECRET, world, type Who, type World } from "./docLimits.testkit";

setDefaultTimeout(60_000);
afterEach(settleWorlds);

// The surfaces that show a doc without being its page: each is asked by the
// member while the doc is the team's, limited, and open again.
const MARKS = [SECRET, "Harbor note"];
const shows = async (run: () => Promise<unknown>) => {
  try { const s = JSON.stringify((await run()) ?? null); return MARKS.some((m) => s.includes(m)); } catch { return false; }
};

async function furnished() {
  const w = await world();
  const now = Date.now();
  const more = await w.t.run(async (ctx) => {
    const db = ctx.db as any;
    const work = { user_id: w.ids.owner, team_id: w.ids.team, workspace: `team:${w.ids.team}`, project_id: w.ids.project, created_at: now, updated_at: now };
    const plan = await db.insert("plans", { ...work, short_id: "pl-7", title: "Pier plan", status: "active", source: "human", doc_id: w.ids.note });
    const task = await db.insert("tasks", { ...work, short_id: "ct-7", title: "Paint", status: "open", priority: "medium", task_type: "task", source: "human", plan_id: plan });
    const board = await db.insert("docs", { ...work, title: "Harbor note board", content: SECRET, doc_type: "board", source: "human" });
    await db.insert("live_search", { doc_id: board, workspace: `team:${w.ids.team}`, text: `Harbor note board\n${SECRET} planks`, updated_at: now });
    const call = await db.insert("transcripts", { room_key: `team:${w.ids.team}`, team_id: w.ids.team, workspace: `team:${w.ids.team}`, started_by: w.ids.owner, user_id: w.ids.owner, status: "live", started_at: now, created_at: now, updated_at: now, short_id: "cl-7", board_doc_id: board });
    await db.patch(w.ids.note, { pinned: true, plan_id: plan, task_ids: [task] });
    return { plan, task, board, call };
  });
  await w.as("owner").mutation(api.docSync.updatePresence, { doc_id: w.ids.note, draft_text: SECRET } as any);
  return { ...w, more };
}

const doors = (w: World & { more: any }, who: Who): Record<string, () => Promise<unknown>> => {
  const q = w.as(who);
  const user_id = w.ids[who];
  const api_token = w.token(who);
  const tool = (name: string, args: unknown) => () => w.t.query(internal.mcpTools.run, { user_id, tool: name, args, auth: "grant" });
  return {
    detailPage: () => q.query(api.taskMining.webGetDocDetail, { id: w.ids.note }),
    presenceDraft: () => q.query(api.docSync.getPresence, { doc_id: w.ids.note }),
    toolRead: tool("read_doc", { id: `doc:${w.ids.note}` }),
    toolSearch: tool("list_docs", { query: "Harbor note" }),
    toolList: tool("list_docs", {}),
    pinnedInProject: () => w.t.query(api.projectContext.forSession, { api_token, project_id: String(w.ids.project) }),
    projectTimeline: () => w.t.query(api.projectUpdates.timeline, { api_token, id: w.ids.project }),
    projectOutputs: () => w.t.query(api.projectOutputs.items, { api_token, project_id: String(w.ids.project), session_ids: [], elsewhere_ids: [], task_ids: [], plan_ids: [] }),
    taskEvidence: () => w.t.query(api.taskEvidence.get, { api_token, task_id: "ct-7" }),
    planPage: () => q.query(api.plans.webGet, { id: w.more.plan } as any),
    planCommand: () => w.post(who, "/cli/plans/get", { short_id: "pl-7" }),
    ownersDocs: () => q.query(api.users.getUserDocs, { user_id: w.ids.owner }),
  };
};
const boardDoors = (w: World & { more: any }, who: Who): Record<string, () => Promise<unknown>> => ({
  searchInside: () => w.as(who).query(api.liveSearch.search, { query: "Harbor" }),
  liveState: () => w.as(who).query(api.docs.webGet, { id: w.more.board }),
});

describe("the surfaces that show a doc without being its page", () => {
  test("follow the limit, for a member and an admin, and its opening", async () => {
    const w = await furnished();
    const table = async (who: Who) => {
      const out: Record<string, boolean> = {};
      for (const [name, run] of Object.entries({ ...doors(w, who), ...boardDoors(w, who) })) out[name] = await shows(run);
      return out;
    };
    const all = await table("member");
    expect(Object.entries(all).filter(([, open]) => !open)).toEqual([]);
    await w.limit("owner", w.ids.note);
    await w.limit("owner", w.more.board);
    await Bun.sleep(20);
    await w.t.finishInProgressScheduledFunctions();
    for (const who of ["member", "admin"] as Who[]) expect(Object.entries(await table(who)).filter(([, open]) => open)).toEqual([]);
    await w.limit("owner", w.ids.note, { off: true });
    await w.limit("owner", w.more.board, { off: true });
    await Bun.sleep(20); // the search row is written again right after the change, in its own step
    await w.t.finishInProgressScheduledFunctions();
    expect(await table("member")).toEqual(all);
  });

  test("its version and the Lab refuse too", async () => {
    const w = await furnished();
    await w.limit("owner", w.ids.note);
    await expect(w.as("member").query(api.docSync.latestVersion, { id: w.ids.note })).rejects.toThrow();
    await expect(w.as("member").mutation(api.docSync.claimDrafts, { doc_id: w.ids.note, claims: [] })).rejects.toThrow();
    await expect(w.as("member").mutation(internal.docLab.admitRun, { doc_id: w.ids.note })).rejects.toThrow(/not found/i);
    expect(await w.as("owner").mutation(internal.docLab.admitRun, { doc_id: w.ids.note })).toBeTruthy();
  });

  test("a board that people joining a call are let into keeps them out while limited, and lets them in once open", async () => {
    const w = await furnished();
    await w.patch(w.more.board, { workspace: `user:${w.ids.owner}` });
    await w.limit("owner", w.more.board);
    await w.t.run((ctx) => grantRoomBoard(ctx as any, `team:${w.ids.team}`, [w.ids.member]));
    const board = () => w.as("member").query(api.docs.webGet, { id: w.more.board });
    expect((await w.get(w.more.board as any) as any).owner_limit.readers).toEqual([w.ids.member]);
    expect(await board()).toBeNull();
    await w.limit("owner", w.more.board, { off: true });
    expect(await board()).not.toBeNull();
  });
});
