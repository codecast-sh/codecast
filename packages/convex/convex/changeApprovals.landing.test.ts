// Codecast's `approval` status on a run's landing commit, with no pull request (ct-100350 "landing"): the same rule
// read from GitHub's comparison of the default branch with the commit, keyed by the run. The rule itself and the
// pull request's status are changeApprovals.test.ts.
import { describe, expect, test } from "bun:test";
import { getFunctionName } from "convex/server";
import { makeFakeDb } from "./testDb";
import { evaluateLanding, settle, sweepLandings } from "./changeApprovals";
import { actionCtx, gh, github, installation, LAND_PATCH, MB, REPO, useMockedGitHub } from "./changeApprovals.testkit";
import { approvalStampFor, claimPress, settleCardApproval } from "./lib/changeApprovalRows";

useMockedGitHub();

describe("a landing commit, with no pull request", () => {
  const SQUASH = "5".repeat(40);
  const CARRIED = "6".repeat(40);
  const JUDGED = "outreach/line/change/land.cast";
  const reviewed = (mechanism: boolean, head = SQUASH) => ({ node_statuses: [{ node_id: "review", status: "completed", session_id: "rev", started_at: 2 }], review_verdict: { node_id: "review", verdict: "ship", head_sha: head, mechanism, at: 3, attempt: 1 } });
  const landingRun = (over: Record<string, any> = {}) => ({
    _id: "run1", user_id: "host", team_id: "team1", status: "running", created_at: 1, task_id: "t1", primary_conversation_id: "c_log",
    landing: { repository: REPO, first_sha: SQUASH, sha: SQUASH, at: 1 }, ...reviewed(false), ...over,
  });
  const users = [{ _id: "u_jason", name: "Jason Benn" }, { _id: "u_ashot", name: "Ashot" }, { _id: "host", name: "Host" }];
  const world = (tables: Record<string, any[]> = {}) => {
    const scheduled: Array<{ name: string; args: any }> = [];
    const db = makeFakeDb(structuredClone({
      github_app_installations: [installation], pull_requests: [], change_approvals: [], users, team_memberships: users.map((u, i) => ({ _id: `m${i}`, team_id: "team1", user_id: u._id })),
      conversations: [{ _id: "c_log", session_id: "wf-run1", user_id: "host", title: "Change" }], anchors: [], session_decisions: [], decision_inbox: [], task_comments: [], pending_messages: [], counters: [],
      tasks: [{ _id: "t1", title: "Edit land", user_id: "host" }], workflow_runs: [landingRun()], ...tables,
    }));
    const ctx = { db, scheduler: { runAfter: async (_ms: number, ref: any, args: any) => { scheduled.push({ name: getFunctionName(ref), args }); } } };
    return { db, ctx, scheduled, run: () => db._tables.workflow_runs[0] };
  };
  const people = { title: "Edit land", area_owner: { user_id: "u_ashot", name: "Ashot" }, engineers: [{ user_id: "u_jason", name: "Jason" }] };
  const args = { repository: REPO, run_id: "run1", head_sha: SQUASH, judged: [JUDGED], key: "k1", whole_key: "w1", people };
  const cards = (db: any) => db._tables.session_decisions.filter((d: any) => d.approval_card);

  /** GitHub as a landing reads it: the repository's default branch and main's comparison with the commit. */
  function landingGitHub(sha: string, over: Record<string, any> = {}) {
    github();
    const files = [{ filename: JUDGED, status: "modified", patch: LAND_PATCH, additions: 1, deletions: 1 }];
    gh.routes.unshift(
      { method: "GET", match: new RegExp(`/repos/${REPO}$`), reply: () => ({ json: { default_branch: "main" } }) },
      { method: "GET", match: new RegExp(`/compare/main\\.\\.\\.${sha}$`), reply: () => ({ json: { ahead_by: 1, merge_base_commit: { sha: MB }, files, commits: [{ commit: { message: "Edit land\n\nRequested-by: Samvit" }, author: { login: "x" } }], ...over } }) },
    );
  }

  test("the status is worked out from main's comparison with the commit and posted on it, and stored on the run's landing", async () => {
    landingGitHub(SQUASH);
    const w = world();
    const { ctx } = actionCtx(w.db);
    const out: any = await (evaluateLanding as any)._handler(ctx, { repository: REPO, run_id: "run1", sha: SQUASH });
    expect(out).toMatchObject({ state: "pending", description: `needs Samvit: edits ${JUDGED}`, posted: true, context: "approval (shadow)", head_sha: SQUASH });
    const post = gh.calls.find((c) => c.method === "POST" && /statuses/.test(c.url))!;
    expect(post.url).toEndWith(`/repos/${REPO}/statuses/${SQUASH}`);
    // Nothing on the landing path reads a pull request.
    expect(gh.calls.some((c) => /\/pulls/.test(c.url))).toBe(false);
    expect(w.run().landing.approval).toMatchObject({ head_sha: SQUASH, state: "pending", judged_files: [JUDGED], run_id: "run1" });
    expect(w.run().landing.approval.whole_key).toMatch(/^whole:[0-9a-f]{40}$/);
  });

  test("nothing is posted for a commit GitHub does not have yet, one main already holds, or a run that can no longer land it", async () => {
    const posts = () => gh.calls.filter((c) => c.method === "POST" && /statuses/.test(c.url)).length;
    landingGitHub(SQUASH);
    gh.routes.unshift({ method: "GET", match: new RegExp(`/compare/main\\.\\.\\.${SQUASH}$`), reply: () => ({ status: 404 }) });
    expect(await (evaluateLanding as any)._handler(actionCtx(world().db).ctx, { repository: REPO, run_id: "run1" })).toEqual({ opted: true, open: false });
    gh.routes.shift();
    gh.routes.unshift({ method: "GET", match: new RegExp(`/compare/main\\.\\.\\.${SQUASH}$`), reply: () => ({ json: { ahead_by: 0, status: "identical", files: [], commits: [] } }) });
    expect(await (evaluateLanding as any)._handler(actionCtx(world().db).ctx, { repository: REPO, run_id: "run1" })).toEqual({ opted: true, open: false });
    for (const over of [{ status: "completed" }, { status: "failed" }, { merge: { sha: SQUASH, branch: "b", into: "main", at: 2 } }]) {
      expect(await (evaluateLanding as any)._handler(actionCtx(world({ workflow_runs: [landingRun(over)] }).db).ctx, { repository: REPO, run_id: "run1" })).toEqual({ opted: true, open: false });
    }
    expect(posts()).toBe(0);
  });

  test("a run whose account is not in the repository's team moves no status there, by landing or by pull request", async () => {
    landingGitHub(SQUASH);
    const stranger = landingRun({ _id: "run_x", user_id: "u_x", team_id: "team_x", pr: { repository: REPO, number: 12, first_head_sha: SQUASH, head_sha: SQUASH, at: 1 } });
    const w = world({ workflow_runs: [stranger], users: [...users, { _id: "u_x", name: "X" }], team_memberships: [{ _id: "mx", team_id: "team_x", user_id: "u_x" }] });
    expect(await (evaluateLanding as any)._handler(actionCtx(w.db).ctx, { repository: REPO, run_id: "run_x" })).toEqual({ opted: true, open: false });
    expect(gh.calls.some((c) => c.method === "POST")).toBe(false);
    // On a pull request it stands behind nothing: the review it claims is not the change's.
    expect(await (settle as any)._handler(w.ctx, { repository: REPO, pr_number: 12, head_sha: SQUASH, judged: [], key: "", whole_key: "w1", people })).toMatchObject({ state: "pending", description: "waiting for codecast's automatic review" });
  });

  test("a Ship press ties to the first landing commit's judged diff, and still does on the commit carried onto a newer main", async () => {
    const press = { _id: "p1", repository: REPO, workflow_run_id: "run1", source: "ship_press", files: [JUDGED], user_id: "u_jason", created_at: 1 };
    const carried = landingRun({ pressed_approval_id: "p1", landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 2 }, station_rebases: [{ from: SQUASH, to: CARRIED, at: 2, attempt: 1 }] });
    const w = world({ workflow_runs: [carried], change_approvals: [press] });
    expect(await (settle as any)._handler(w.ctx, { ...args, head_sha: CARRIED, first_key: "k1" })).toMatchObject({ state: "success", description: "approved by Jason Benn (Ship press)" });
    const tied = w.db._tables.change_approvals[0];
    expect(tied).toMatchObject({ judged_key: "k1", head_sha: CARRIED });
    expect(tied.pr_number).toBeUndefined();
    expect(w.run().landing.approval).toMatchObject({ head_sha: CARRIED, state: "success", judged_key: "k1", whole_key: "whole:w1" });
    // An unrelated commit (no recorded rebase from the first) ties nothing.
    const unrelated = world({ workflow_runs: [{ ...carried, station_rebases: [] }], change_approvals: [press] });
    expect(await (settle as any)._handler(unrelated.ctx, { ...args, head_sha: CARRIED })).toMatchObject({ state: "pending" });
    expect(unrelated.db._tables.change_approvals[0].judged_key).toBeUndefined();
  });

  test("a recorded rebase to a commit whose judged diff is not the first commit's binds no press: a person is asked", async () => {
    const press = { _id: "p1", repository: REPO, workflow_run_id: "run1", source: "ship_press", files: [JUDGED], user_id: "u_jason", created_at: 1 };
    const carried = landingRun({ pressed_approval_id: "p1", landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 2 }, station_rebases: [{ from: SQUASH, to: CARRIED, at: 2, attempt: 1 }], ...reviewed(false, CARRIED) });
    // The first commit's diff unread (it is gone, or unreadable) or different: the claimed link is not taken on trust.
    for (const first_key of [undefined, "k_first"]) {
      const w = world({ workflow_runs: [carried], change_approvals: [press] });
      expect(await (settle as any)._handler(w.ctx, { ...args, head_sha: CARRIED, ...(first_key ? { first_key } : {}) })).toMatchObject({ state: "pending", description: `needs Jason Benn: edits ${JUDGED}` });
      expect(w.db._tables.change_approvals[0].judged_key).toBeUndefined();
      expect(cards(w.db)).toHaveLength(1);
    }
    // End to end: the evaluation reads the first commit's diff from GitHub too, and a different one there ties nothing.
    landingGitHub(CARRIED);
    const other = [{ filename: JUDGED, status: "modified", patch: "@@ -1 +1 @@\n-a\n+something else\n", additions: 1, deletions: 1 }];
    gh.routes.unshift({ method: "GET", match: new RegExp(`/compare/main\\.\\.\\.${SQUASH}$`), reply: () => ({ json: { ahead_by: 1, merge_base_commit: { sha: MB }, files: other, commits: [{ commit: { message: "Edit land" }, author: { login: "x" } }] } }) });
    const e2e = world({ workflow_runs: [carried], change_approvals: [press] });
    expect(await (evaluateLanding as any)._handler(actionCtx(e2e.db).ctx, { repository: REPO, run_id: "run1" })).toMatchObject({ state: "pending", head_sha: CARRIED });
    expect(gh.calls.some((c) => c.url.endsWith(`/compare/main...${SQUASH}`))).toBe(true);
    expect(e2e.db._tables.change_approvals[0].judged_key).toBeUndefined();
  });

  test("a carried commit with the first commit's very diff is approved by the press end to end", async () => {
    landingGitHub(CARRIED);
    const files = [{ filename: JUDGED, status: "modified", patch: LAND_PATCH, additions: 1, deletions: 1 }];
    gh.routes.unshift({ method: "GET", match: new RegExp(`/compare/main\\.\\.\\.${SQUASH}$`), reply: () => ({ json: { ahead_by: 1, merge_base_commit: { sha: MB }, files, commits: [{ commit: { message: "Edit land" }, author: { login: "x" } }] } }) });
    const press = { _id: "p1", repository: REPO, workflow_run_id: "run1", source: "ship_press", files: [JUDGED], user_id: "u_jason", created_at: 1 };
    const carried = landingRun({ pressed_approval_id: "p1", landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 2 }, station_rebases: [{ from: SQUASH, to: CARRIED, at: 2, attempt: 1 }], ...reviewed(false, CARRIED) });
    const w = world({ workflow_runs: [carried], change_approvals: [press] });
    expect(await (evaluateLanding as any)._handler(actionCtx(w.db).ctx, { repository: REPO, run_id: "run1" })).toMatchObject({ state: "success", head_sha: CARRIED });
    expect(w.db._tables.change_approvals[0]).toMatchObject({ head_sha: CARRIED });
  });

  test("the sweep picks up live landings whose commit has no settled success, and leaves the rest", async () => {
    const at = (id: string, over: Record<string, any>) => landingRun({ _id: id, ...over });
    const ok = { head_sha: SQUASH, state: "success", description: "ok" };
    const w = world({ workflow_runs: [
      at("never", {}),
      at("unposted", { landing: { repository: REPO, first_sha: SQUASH, sha: SQUASH, at: 1, approval: { ...ok, state: "unposted" } } }),
      at("waiting", { status: "pending", landing: { repository: REPO, first_sha: SQUASH, sha: SQUASH, at: 1, approval: { ...ok, state: "pending" } } }),
      at("moved", { landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 1, approval: ok } }),
      at("settled", { landing: { repository: REPO, first_sha: SQUASH, sha: SQUASH, at: 1, approval: ok } }),
      at("done", { status: "completed" }),
      at("merged", { merge: { sha: SQUASH, branch: "b", into: "main", at: 2 } }),
      at("elsewhere", { landing: { repository: "other/repo", first_sha: SQUASH, sha: SQUASH, at: 1 } }),
    ] });
    expect(((await (sweepLandings as any)._handler(w.ctx, { repository: REPO })) as string[]).sort()).toEqual(["moved", "never", "unposted", "waiting"]);
  });

  test("a mechanism asks a person on a card about the landing; their Approve merge is the run's, keyed by its diff, and nobody else's run counts", async () => {
    const w = world({ workflow_runs: [landingRun(reviewed(true))], change_approvals: [
      // Another run's approval of the very same whole diff approves nothing here.
      { _id: "other", repository: REPO, workflow_run_id: "run2", judged_key: "whole:w1", source: "card", files: [JUDGED], user_id: "u_ashot", created_at: 1 },
    ] });
    expect(await (settle as any)._handler(w.ctx, args)).toMatchObject({ state: "pending", description: "needs Ashot: the review called it a mechanism" });
    const [card] = cards(w.db);
    expect(card.question).toBe(`Approve landing ${REPO}@${SQUASH.slice(0, 10)}: Edit land?`);
    expect(card.approval).toMatchObject({ repository: REPO, sha: SQUASH, run_id: "run1", judged_key: "whole:w1", reason: "mechanism", asked: ["u_ashot"] });
    expect(card.approval.pr_number).toBeUndefined();
    expect(card.context_md).toContain(`https://github.com/${REPO}/commit/${SQUASH}`);
    expect(w.run().landing.approval).toMatchObject({ card_id: card._id, card_key: "whole:w1:mechanism" });
    await settleCardApproval(w.ctx as any, card, { status: "answered", answer_index: 0 }, { kind: "user", user_id: "u_ashot" as any, signed_in: true }, 50);
    const approval = w.db._tables.change_approvals.find((a: any) => a.decision_id === card._id);
    expect(approval).toMatchObject({ workflow_run_id: "run1", judged_key: "whole:w1", head_sha: SQUASH, source: "card" });
    expect(approval.pr_number).toBeUndefined();
    expect(w.scheduled).toContainEqual({ name: "changeApprovals:evaluateLanding", args: { repository: REPO, run_id: "run1", sha: SQUASH, post: true } });
    expect(await (settle as any)._handler(w.ctx, args)).toMatchObject({ state: "success", description: `approved by Ashot (${card.short_id})` });
  });

  test("the run's own card stamps the landing it shows, and its Ship approves both keys for that run", async () => {
    const w = world();
    await (settle as any)._handler(w.ctx, args);
    const stamp: any = await approvalStampFor(w.ctx as any, "run1" as any);
    expect(stamp).toEqual({ approval: { repository: REPO, run_id: "run1", sha: SQUASH, judged_key: "k1", whole_key: "whole:w1", files: [JUDGED] } });
    const own = { _id: "sd_own", user_id: "host", workflow_run_id: "run1", options: [{ label: "Ship" }, { label: "Revise" }], conversation_id: "c_log", ...stamp };
    await settleCardApproval(w.ctx as any, own as any, { status: "answered", answer_index: 0 }, { kind: "user", user_id: "host" as any, signed_in: true }, 60);
    expect(w.db._tables.change_approvals.map((a: any) => [a.judged_key, a.workflow_run_id, a.head_sha, a.pr_number])).toEqual([["k1", "run1", SQUASH, undefined], ["whole:w1", "run1", SQUASH, undefined]]);
    // A carry moves the landing on: the stamp follows only once the new commit's status is worked out.
    w.run().landing = { ...w.run().landing, sha: CARRIED };
    expect(await approvalStampFor(w.ctx as any, "run1" as any)).toEqual({});
  });

  test("an approval carries to another run of the same task while its diff is unchanged; a changed diff asks again", async () => {
    // run1 stopped (main stayed red); the session ran the change again as run2, which landed a new commit of the same diff.
    const stopped = landingRun({ status: "failed" });
    const again = landingRun({ _id: "run2", created_at: 10, ...reviewed(true, CARRIED), review_verdict: { ...reviewed(true, CARRIED).review_verdict, attempt: 10 }, node_statuses: [{ node_id: "review", status: "completed", session_id: "rev", started_at: 11 }], landing: { repository: REPO, first_sha: CARRIED, sha: CARRIED, at: 10 } });
    const cardYes = { _id: "a1", repository: REPO, workflow_run_id: "run1", task_id: "t1", judged_key: "whole:w1", source: "card", files: [JUDGED], user_id: "u_ashot", decision_id: "sd_1", created_at: 5 };
    const w = world({ workflow_runs: [again, stopped], change_approvals: [cardYes], session_decisions: [{ _id: "sd_1", short_id: "sd-1" }] });
    const run2 = { ...args, run_id: "run2", head_sha: CARRIED };
    expect(await (settle as any)._handler(w.ctx, run2)).toMatchObject({ state: "success", description: "approved by Ashot (sd-1)" });
    expect(cards(w.db)).toEqual([]);
    // Another task's approval of the same diff is not this task's.
    const other = world({ workflow_runs: [again, stopped], change_approvals: [{ ...cardYes, task_id: "t9", workflow_run_id: "run9" }] });
    expect(await (settle as any)._handler(other.ctx, run2)).toMatchObject({ state: "pending", description: "needs Ashot: the review called it a mechanism" });
    // The new run's diff changed: asked again.
    expect(await (settle as any)._handler(w.ctx, { ...run2, whole_key: "w2" })).toMatchObject({ state: "pending", description: "needs Ashot: the review called it a mechanism" });
    // A Revise on the new run's own card takes back the earlier run's yes too: an earlier yes never outlives a later no.
    const revise = { _id: "sd_own2", workflow_run_id: "run2", options: [{ label: "Ship" }, { label: "Revise" }], conversation_id: "c_log" };
    await settleCardApproval(w.ctx as any, revise as any, { status: "answered", answer_index: 1 }, { kind: "user", user_id: "host" as any, signed_in: true }, 70);
    expect(w.db._tables.change_approvals[0].revoked_at).toBe(70);
    expect(await (settle as any)._handler(w.ctx, run2)).toMatchObject({ state: "pending" });
  });

  test("a Ship press an earlier run of the task claimed but never tied (it stopped before pushing) is the next run's press", async () => {
    const stopped = landingRun({ status: "failed", pressed_approval_id: "p1", landing: undefined });
    const again = landingRun({ _id: "run2", landing: { repository: REPO, first_sha: CARRIED, sha: CARRIED, at: 10 }, ...reviewed(false, CARRIED) });
    const press = { _id: "p1", repository: REPO, workflow_run_id: "run1", task_id: "t1", source: "ship_press", files: [JUDGED], user_id: "u_jason", created_at: 1 };
    const w = world({ workflow_runs: [again, stopped], change_approvals: [press] });
    expect(await (settle as any)._handler(w.ctx, { ...args, run_id: "run2", head_sha: CARRIED })).toMatchObject({ state: "success", description: "approved by Jason Benn (Ship press)" });
    expect(w.db._tables.change_approvals[0]).toMatchObject({ judged_key: "k1", head_sha: CARRIED, task_id: "t1" });
  });

  test("a press is stamped with the task of the run that claims it", async () => {
    const w = world({ change_approvals: [{ _id: "p1", repository: REPO, source: "ship_press", files: [JUDGED], user_id: "u_jason", conversation_id: "c_log", created_at: 100 }] });
    expect(await claimPress(w.ctx as any, "run1" as any, "c_log" as any, 200)).toBe("p1");
    expect(w.db._tables.change_approvals[0]).toMatchObject({ workflow_run_id: "run1", task_id: "t1" });
  });

  test("a run of a change takes a press that names it, wherever it was pressed, and leaves one that names none", async () => {
    const press = { repository: REPO, source: "ship_press", files: [JUDGED], user_id: "u_jason", created_at: 100 };
    const w = world({ workflow_runs: [landingRun({ change_id: "chg_a" })], change_approvals: [{ ...press, _id: "p1", conversation_id: "c_log" }, { ...press, _id: "p2", conversation_id: "c_other", change_id: "chg_a" }] });
    expect(await claimPress(w.ctx as any, "run1" as any, "c_log" as any, 200)).toBe("p2");
    expect(w.db._tables.change_approvals[0].workflow_run_id).toBeUndefined();
  });

  test("a settle for a commit the run has since replaced changes nothing and says so", async () => {
    const w = world({ workflow_runs: [landingRun({ landing: { repository: REPO, first_sha: SQUASH, sha: CARRIED, at: 2 } })] });
    expect(await (settle as any)._handler(w.ctx, args)).toEqual({ state: "pending", description: `replaced by ${CARRIED.slice(0, 10)}`, context: "approval (shadow)" });
    expect(w.run().landing.approval).toBeUndefined();
    await expect((settle as any)._handler(w.ctx, { ...args, pr_number: 7 })).rejects.toThrow("one of them");
  });
});
