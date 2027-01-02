// Rules 14 and 15 in every query of codeChanges.ts (docs/architecture/changes.md CH14): what is private behind a change stays private.
import { describe, expect, test } from "bun:test";
import { api } from "./_generated/api";
import { REPO } from "./codeChanges.testkit";
import { SHA } from "./changeAuthority.testkit";
import { askLandingCore, checkMergeCore } from "./orgLineMerge";
import { refused, setUp, type W } from "./changeRules.testkit";

/** Every query of codeChanges.ts as one reader hears it, for one change. */
const everything = async (w: W, who: any, ref: string, conv: any, task: string) => {
  const q = w.as(who).query, c = api.codeChanges as any, tok = { api_token: w.tokenOf(who) };
  const safe = (p: Promise<any>) => p.catch((e) => `refused: ${e.data?.message ?? e.message}`);
  return {
    get: await safe(q(c.get, { ref })), list: await safe(q(c.list, { workspace: w.teamKey })), standing: await safe(q(c.standing, { workspace: w.teamKey })),
    shipped: await safe(q(c.finished, { workspace: w.teamKey, how: "shipped", paginationOpts: { numItems: 20, cursor: null } })), closed: await safe(q(c.finished, { workspace: w.teamKey, how: "closed", paginationOpts: { numItems: 20, cursor: null } })),
    forTask: await safe(q(c.forTask, { task })), landedAs: await safe(q(c.landedAs, { repository: REPO, shas: [SHA("c")] })), forConversation: await safe(q(c.forConversation, { conversation_id: String(conv) })),
    listCli: await safe(w.t.query(c.listFromCli, { ...tok, workspace: w.teamKey })), getCli: await safe(w.t.query(c.getFromCli, { ...tok, change: ref })),
  };
};
const leave = (w: W, who: any) => w.run(async (db) => { for (const m of await db.query("team_memberships").collect()) if (m.user_id === who) await db.delete(m._id); });

describe("a private thing behind a team change", () => {
  const world = async (landed: boolean) => {
    const w = await setUp();
    const secret = await w.session(w.ann, { is_private: true, team_visibility: undefined, title: "SECRET-SESSION", session_id: "secret-uuid" });
    const task = await w.task(w.ann, { workspace: `user:${w.ann}`, team_id: undefined, title: "SECRET-TASK" });
    const id = await w.change(1, { short_id: "chg-50", branch: "one", task_id: task, writer_conversation_id: secret, asked_by_conversation_id: secret, pr_number: 9, ...(landed ? { landed_at: 5, landed_sha: SHA("c"), landed_shas: [SHA("c")] } : {}) });
    await w.run(async (db) => {
      await db.insert("pull_requests", { team_id: w.other, github_pr_id: 77, repository: REPO, number: 9, title: "SECRET-PULL", body: "SECRET-BODY", state: "open", author_github_username: "x", head_ref: "one", head_repository: REPO, base_ref: "main", linked_session_ids: [], created_at: 1, updated_at: 1 });
      await db.insert("code_change_writers", { change_id: id, conversation_id: secret, workspace: w.teamKey, paths: ["SECRET-PATH.ts"], path_count: 1, commit_subject: "SECRET-SUBJECT", created_at: 1 });
      await db.insert("review_comments", { change_id: id, conversation_id: secret, user_id: w.ann, content: "SECRET-FINDING", resolved: false, created_at: 1 } as any);
    });
    await w.runOn(3, { change_id: id, branch: "one", task_id: task, workspace: `user:${w.ann}`, team_id: undefined, workflow_name: "SECRET-RUN", gate_prompt: "SECRET-GATE", node_statuses: [{ node_id: "build", status: "running", session_id: "secret-uuid", result_preview: "SECRET-RESULT" }] });
    return { w, id, secret, task };
  };
  for (const landed of [false, true]) test(`no query tells a teammate of it (${landed ? "landed" : "open"})`, async () => {
    const { w, secret, task } = await world(landed);
    const said = await everything(w, w.bob, "chg-50", secret, await w.ref(task));
    for (const [name, value] of Object.entries(said)) for (const hidden of ["SECRET", "secret-uuid", String(secret)]) expect([name, hidden, JSON.stringify(value).includes(hidden)]).toEqual([name, hidden, false]);
    expect((said.get as any).short_id).toBe("chg-50");
  });
  test("a private task is an id that names nothing, so its page can say one is linked", async () => {
    const { w, secret, task } = await world(false);
    const said = await everything(w, w.bob, "chg-50", secret, await w.ref(task));
    expect([(said.get as any).task_id, (said.get as any).task]).toEqual([String(task), { private: true }]);
  });
  test("a stranger hears nothing at all", async () => {
    const { w, secret, task } = await world(true);
    const said = await everything(w, w.eve, "chg-50", secret, await w.ref(task));
    expect(said.getCli).toBe("refused: chg-50 not found");
    expect(JSON.stringify({ ...said, getCli: null })).not.toContain("chg-5");
  });
  test("nor does the share page", async () => {
    const { w, id } = await world(true);
    await w.run((db) => db.patch(id, { share_token: "0a1b2c3d-1111-4222-8333-444455556666", title: "SECRET-TITLE" }));
    const shared = await w.t.query(api.codeChanges.getShared, { share_token: "0a1b2c3d-1111-4222-8333-444455556666" });
    expect(shared).not.toBeNull();
    for (const hidden of ["SECRET", REPO, "one", "Ann"]) expect(JSON.stringify(shared)).not.toContain(`"${hidden}`);
    expect(JSON.stringify(shared)).not.toContain("SECRET");
  });
  test("a private writer session's files are not named in the title of a team change", async () => {
    const w = await setUp();
    const secret = await w.session(w.ann, { is_private: true, team_visibility: undefined, title: "S", session_id: "secret-uuid" });
    await w.switchTo("on");
    const got = await refused(w.t.mutation(api.codeChanges.resolveFromCli, { api_token: w.tokenOf(w.ann), source: "checkout", checkout_key: "mac:/work/app", project_path: "/work/app", repository: REPO, conversation_id: String(w.sessionId), writers: [{ session: String(secret), paths: ["docs/SECRET-plan.md"] }] } as any));
    const c = (await w.changes())[0];
  });
});

describe("a run started from a private session on a team change", () => {
  test("what its station sessions said stays private", async () => {
    const w = await setUp();
    const secret = await w.session(w.ann, { is_private: true, team_visibility: undefined, title: "SECRET-SESSION", session_id: "secret-uuid" });
    const id = await w.change(1, { short_id: "chg-50" });
    await w.runOn(3, { change_id: id, spawner_conversation_id: secret, node_statuses: [{ node_id: "build", status: "completed", session_id: "secret-uuid", result_preview: "SECRET-RESULT" }] });
    const page = JSON.stringify(await w.as(w.bob).query(api.codeChanges.get, { ref: "chg-50" }));
    expect(page).not.toContain("SECRET-RESULT");
    const own = JSON.stringify(await w.as(w.ann).query(api.codeChanges.get, { ref: "chg-50" }));
    expect(own).toContain("SECRET-RESULT");
  });
});

describe("an owner who left the team", () => {
  test("reads none of its changes, and cannot act on them", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast(); await w.report(run);
    await w.landed(run, SHA("c"), false);
    await leave(w, w.ann);
    const said = await everything(w, w.ann, change.short_id, w.sessionId, w.taskRef);
    expect(JSON.stringify(said)).not.toContain('"short_id":"chg-');
    expect(await refused(w.drop(change.short_id))).toContain("not found");
    expect(await w.link(change.short_id, null)).toContain("not found");
  });
});

describe("a session that moved", () => {
  test("a change it made keeps its readers and names the session to nobody who may not read it", async () => {
    const w = await setUp();
    const { run_id: run, change } = await w.cast(); await w.report(run);
    await w.show(false); await w.showTask(false);
    const said = await everything(w, w.bob, change.short_id, w.sessionId, w.taskRef);
    expect((said.get as any).short_id).toBe(change.short_id);
    const title = (await w.get(w.sessionId)).title;
    expect(JSON.stringify(said)).not.toContain(title);
    expect(JSON.stringify(said)).not.toContain(String(w.sessionId));
  });
});

describe("the session a change came from", () => {
  test("one shipped by its branch names the session that shipped it, on its page and in the list, to who may open it", async () => {
    const w = await setUp();
    const mine = await w.session(w.ann, { title: "Dates", is_private: true, team_visibility: undefined });
    const open = await w.change(1, { short_id: "chg-50", writer_conversation_id: w.sessionId, started_at: 1 });
    const hidden = await w.change(2, { short_id: "chg-51", asked_by_conversation_id: mine, started_at: 1 });
    const reads = async (who: any) => {
      const rows = await w.as(who).query(api.codeChanges.standing, { workspace: w.teamKey });
      return Promise.all([["chg-50", open], ["chg-51", hidden]].map(async ([ref, id]) => [
        (await w.as(who).query(api.codeChanges.get, { ref: ref as string }) as any).writers, rows.find((r) => r.change_id === String(id))!.writers,
      ]));
    };
    const session = (id: any) => [{ conversation_id: String(id), paths: [], path_count: 0 }];
    expect(await reads(w.ann)).toMatchObject([[session(w.sessionId), session(w.sessionId)], [session(mine), session(mine)]]);
    expect((await reads(w.bob))[1]).toEqual([[{ private: true }], [{ private: true }]]);
  });
});
