// Rule 1: with change_minting and change_enforce off, old-shaped calls leave no record of changes.
import { describe, expect, test } from "bun:test";
import { convexTest } from "convex-test";
import { api as typed, internal as typedInternal } from "./_generated/api";
import { hashToken } from "./apiTokens";
import schema from "./schema";
import { allModules } from "./testModules.testkit";

const api = typed as any, internal = typedInternal as any;
const REPO = "acme/app", SHA = (c: string) => c.repeat(40), T0 = 1_790_000_000_000;
const out: Record<string, unknown> = {};
const TABLES = ["workflow_runs", "tasks", "pull_requests", "session_decisions", "change_approvals", "commits", "deploys", "notifications", "task_comments", "comments", "landed_changes", "code_changes", "change_notes", "code_change_writers"];

async function world() {
  const t = convexTest(schema, allModules);
  const ids: any = await t.run(async (ctx) => {
    const db = ctx.db as any;
    const person = async (name: string) => { const id = await db.insert("users", { name }); await db.insert("api_tokens", { user_id: id, token_hash: await hashToken(`tok_${name}`), name: "cli", created_at: T0, last_used_at: T0 }); return id; };
    const ann = await person("Ann"), bob = await person("Bob");
    const team = await db.insert("teams", { name: "Acme", created_at: T0, invite_code: "acme" });
    for (const u of [ann, bob]) await db.insert("team_memberships", { user_id: u, team_id: team, role: "member", joined_at: T0 });
    await db.insert("directory_team_mappings", { user_id: ann, path_prefix: "/work/app", team_id: team, auto_share: true, created_at: T0 });
    await db.insert("github_app_installations", { team_id: team, installation_id: 7, account_login: "acme", account_type: "Organization", account_id: 1, repository_selection: "all", created_at: 1, updated_at: 1 });
    const names = ["start", "build", "merge", "deploy", "exit"];
    const flow = await db.insert("workflows", { user_id: ann, team_id: team, name: "change", slug: "change", source: `digraph change {\n  graph [label="Change", kind="line", takes="change,branch"]\n}`, nodes: names.map((id) => ({ id, label: id, shape: "box", type: id === "start" || id === "exit" ? id : "command" })), edges: names.slice(1).map((to, i) => ({ from: names[i], to })), created_at: T0, updated_at: T0 });
    await db.insert("devices", { user_id: ann, device_id: "mac", label: "Mac", platform: "darwin", cli_version: "1.0.0", local_project_roots: ["/work/app"], last_seen: Date.now() });
    const session = await db.insert("conversations", { user_id: ann, team_id: team, is_private: false, team_visibility: "full", agent_type: "claude_code", session_id: "s-1", title: "Session", started_at: T0, updated_at: T0, message_count: 1, status: "active", git_remote_url: "git@github.com:acme/app.git", project_path: "/work/app" });
    const task = await db.insert("tasks", { user_id: ann, team_id: team, workspace: `team:${team}`, title: "Task", short_id: "ct-101", task_type: "task", priority: "medium", source: "human", status: "open", created_at: T0, updated_at: T0 });
    return { ann, bob, team, flow, session, task };
  });
  let n = 0;
  const said: unknown[] = [];
  const say = async (name: string, p: Promise<any>) => { const v = await p.then((r) => r ?? null, (e) => ({ threw: e.data?.message ?? e.data ?? String(e.message).split("\n")[0] })); said.push([name, v]); return v; };
  const tok = { api_token: "tok_Ann" };
  const drain = async () => { for (let i = 0; i < 3; i++) { await new Promise((r) => setTimeout(r, 5)); await t.finishInProgressScheduledFunctions(); } };
  const event = (type: string, payload: any) => t.run((ctx) => (ctx.db as any).insert("github_webhook_events", { delivery_id: `d${++n}`, event_type: type, processed: false, created_at: Date.now(), payload: JSON.stringify({ repository: { full_name: REPO, default_branch: "main" }, ...payload }) })) as Promise<any>;
  const w = {
    t, ids, say, drain,
    start: (more = {}) => say("start", t.mutation(api.workflow_runs.createFromCli, { ...tok, workflow_name: "change", workflow_id: ids.flow, spawner_session: ids.session, project_path: "/work/app", task_id: "ct-101", ...more })),
    report: (run: any, more = {}) => say("report", t.mutation(api.workflow_runs.updateProgress, { ...tok, run_id: run, current_node_id: "build", node_id: "build", node_status: "running", run_status: "running", runner_device: "mac", ...more })),
    gate: async (run: any, answer: string) => { await say("gate", t.mutation(api.workflow_runs.pauseAtGate, { ...tok, run_id: run, node_id: "build", prompt: "Ship it?", choices: ["Ship", "Revise", "Drop"].map((l) => ({ key: l[0], label: `[${l[0]}] ${l}`, target: "merge" })) })); await say("answer", t.mutation(api.workflow_runs.respondToGateFromCli, { ...tok, run_id: run, response: answer })); },
    check: (run: any) => say("check", t.query(api.orgLineMerge.check, { ...tok, run_id: run })),
    record: (run: any, sha: string, more = {}) => say("record", t.mutation(api.orgLineMerge.record, { ...tok, run_id: run, sha, branch: "one", into: "main", ...more })),
    proof: (run: any) => say("proof", t.query(api.orgLineMerge.mergeProof, { ...tok, run_id: run })),
    cancel: (run: any) => say("cancel", t.mutation(api.workflow_runs.cancelFromCli, { ...tok, run_id: run, reason: "wrong" })),
    resume: (run: any) => say("resume", t.mutation(api.failedRunResume.resumeFromCli, { ...tok, run_id: run, at: "build" })),
    pr: (run: any, number: number) => say("pr", t.mutation(api.orgLineMerge.recordRunPr, { ...tok, run_id: run, repository: REPO, number, head_sha: SHA("b") })),
    pull: (number: number, more = {}) => t.run((ctx) => (ctx.db as any).insert("pull_requests", { team_id: ids.team, github_pr_id: 9000 + number, repository: REPO, number, title: `Pull ${number}`, body: "x", state: "open", author_github_username: "ann", head_ref: "one", head_repository: REPO, base_ref: "main", linked_session_ids: [], created_at: T0, updated_at: T0, ...more })),
    push: async (branch: string, commits: Array<{ id: string; message: string }>, before = SHA("0")) => say("push", t.mutation(internal.githubWebhooks.processPushEvent, { event_id: await event("push", { ref: `refs/heads/${branch}`, before, after: commits.at(-1)!.id, pusher: { name: "ann" }, commits: commits.map((c) => ({ ...c, timestamp: new Date(T0).toISOString(), author: { name: "a", email: "a@x", username: "ann" }, modified: ["a.ts"], distinct: true })) }) })),
    merged: async (number: number, sha: string) => say("merged", t.mutation(internal.githubWebhooks.processPRClosedEvent, { event_id: await event("pull_request", { action: "closed", pull_request: { id: 9000 + number, number, merged: true, merge_commit_sha: sha, merged_at: new Date().toISOString(), closed_at: new Date().toISOString(), head: { sha: SHA("b"), ref: "one" }, base: { ref: "main" } } }) })),
    task: (more: any) => t.run((ctx) => (ctx.db as any).patch(ids.task, more)),
    done: async (name: string) => {
      await drain();
      const rows: any = {};
      for (const table of TABLES) rows[table] = await t.run((ctx) => (ctx.db as any).query(table).collect()).catch(() => []);
      out[name] = clean({ said, rows });
    },
  };
  return w;
}
/** Times, ids and rounding out, so two trees compare. */
const clean = (v: any): any => typeof v === "number" ? (v > 1e12 ? "<time>" : v) : typeof v === "string" ? v.replace(/\d{10,}[a-z_]+/g, (m) => m.replace(/\d+/, "#")).replace(/\d{13}/g, "<time>") : Array.isArray(v) ? v.map(clean) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== undefined && k !== "_creationTime").sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, clean(x)])) : v;

const END = { current_node_id: "exit", node_id: "exit", node_status: "completed", run_status: "completed" };
const WALKS: Record<string, (w: Awaited<ReturnType<typeof world>>) => Promise<void>> = {
  "ship, merge, end": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.gate(r, "Ship"); await w.report(r); await w.check(r); await w.proof(r); await w.record(r, SHA("a")); await w.push("main", [{ id: SHA("a"), message: "Do (ct-101)" }]); await w.report(r, END); },
  "revise then merge check": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.gate(r, "Revise"); await w.report(r); await w.check(r); },
  "no card": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.check(r); await w.record(r, SHA("a"), { observed: true }); await w.report(r, END); },
  "two starts of one task": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.start(); await w.cancel(r); const b = await w.start(); if (b.run_id) await w.report(b.run_id, { branch: "one" }); await w.resume(r); },
  "two starts with no task": async (w) => { const a = await w.start({ task_id: undefined }); await w.report(a.run_id, { branch: "one" }); const b = await w.start({ task_id: undefined }); if (b.run_id) await w.report(b.run_id, { branch: "one" }); },
  "fail and resume": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.report(r, { node_status: "failed", run_status: "failed", fail_reason: "Stopped: tests" }); await w.drain(); await w.resume(r); await w.report(r); },
  "pull request": async (w) => { await w.pull(7); const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.pr(r, 7); await w.gate(r, "Ship"); await w.report(r); await w.merged(7, SHA("a")); await w.push("main", [{ id: SHA("a"), message: "Pull 7 (#7)" }]); await w.check(r); await w.record(r, SHA("a"), { observed: true }); await w.report(r, END); },
  "merged by hand while its card waits": async (w) => { await w.pull(7); const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.pr(r, 7); await w.say("gate", w.t.mutation(api.workflow_runs.pauseAtGate, { api_token: "tok_Ann", run_id: r, node_id: "build", prompt: "Ship it?", choices: ["Ship", "Drop"].map((l) => ({ key: l[0], label: `[${l[0]}] ${l}`, target: "merge" })) })); await w.merged(7, SHA("a")); await w.drain(); await w.resume(r); },
  "drop answer": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.gate(r, "Drop"); await w.report(r, { node_status: "failed", run_status: "failed", fail_reason: "Dropped" }); await w.start(); },
  "revert": async (w) => { const { run_id: r } = await w.start(); await w.report(r, { branch: "one" }); await w.record(r, SHA("a"), { observed: true }); await w.push("main", [{ id: SHA("a"), message: "Do (ct-101)" }]); await w.report(r, END); await w.push("main", [{ id: SHA("c"), message: `Revert "Do"\n\nThis reverts commit ${SHA("a")}.` }], SHA("a")); },
  "approved task": async (w) => { await w.task({ status: "in_review", review_verdict: { verdict: "approve", at: Date.now(), waits: true } }); await w.pull(7, { task_ids: [w.ids.task] }); await w.merged(7, SHA("a")); await w.drain(); },
  "a branch another run of another task ships": async (w) => { const a = await w.start({ branch: "one" }); await w.report(a.run_id, { branch: "one" }); await w.start({ task_id: undefined, branch: "one" }); },
};
describe("both switches off", () => {
  for (const [name, walk] of Object.entries(WALKS)) test(name, async () => {
    const w = await world(); await walk(w); await w.done(name);
    for (const t of ["code_changes", "change_notes", "code_change_writers"]) expect((out[name] as any).rows[t]).toEqual([]);
  });
});
