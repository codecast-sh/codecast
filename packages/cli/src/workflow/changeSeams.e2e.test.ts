// The seams between the three halves of a change (docs/architecture/changes.md CH16), with nothing between them faked:
// `cast flow run` on a session's edits, with no task, asks the real convex functions for its change, makes its run there,
// and the real runner takes the shipped `change` flow through it on real git, its stations' `cast flow …` calls included.
// After every step the change is read back the way a page reads it: codeChanges.get through changeLifecycle.
// Played here: the reviewer and the writer session (no agent runs), GitHub's push, and the deploy target's own report.
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as path from "node:path";
import type { CodeChangeDetail } from "@codecast/shared/contracts/codeChange";
import { changeLifecycle, storedChangeFacts } from "@codecast/shared/changeLifecycle";
import { makeWorld, REPO, type World } from "../../../convex/convex/codeChanges.testkit";
import { parseApiAnswer } from "../castApi";
import { registerFlowCommands, type FlowDeps } from "../flowCommand";
import { freshState, git, sandbox, tool, transcript, useSandbox, write } from "./carry.testkit";
import { serveDevices } from "./devices.testkit";
import { parseWorkflowSource } from "./parser";
import { createRun, readFacts } from "./runCreate";
import { graphToPushPayload, runWorkflow } from "./runner";
import { BUILTIN_WORKFLOW_TEMPLATES } from "./templates";

useSandbox();
const SITE = "https://seams.test";
const WRITER = "jx7wrtr";
const saved = { PATH: process.env.PATH, fetch: globalThis.fetch, log: console.log, error: console.error, exit: process.exit, argv1: process.argv[1]! };
let proxy: ReturnType<typeof Bun.serve> | null = null;
/** A station's `cast` call, run here against the real server. */
let onCast: (argv: string[], env: Record<string, string>, cwd: string) => Promise<{ code: number; out: string }> = async () => ({ code: 0, out: "" });

// `cast` as the flow command and the stations find it: the worktree verbs in shell, the run's start written down for the
// test to make (the flow command waits for it without letting this process answer), and everything else by the commands
// themselves in this process, with the caller's directory and its run's names.
const FAKE_CAST = `#!/bin/bash
case "$1 $2" in
  "ws path") git worktree list --porcelain | sed -n 's/^worktree //p' | grep "/worktrees/$3$" ; exit 0 ;;
  "ws acquire") if [ -e ".codecast/worktrees/$3" ]; then git -C ".codecast/worktrees/$3" checkout -q "$5"; else git worktree add -q ".codecast/worktrees/$3" "$5"; fi; echo '{"state":"ready"}'; exit 0 ;;
  "workflow run") printf '%s\\x1f' "$@" > "$SEAM_STARTED"; echo '{"run_id":"made below","change":"named below"}'; exit 0 ;;
esac
body=$(for a in "$@"; do printf '%s' "$a" | base64 | tr -d '\\n'; printf '\\n'; done)
answer=$(mktemp)
code=$(printf '%s' "$body" | curl -s -o "$answer" -w '%{header_json}' --data-binary @- -H "x-cwd: $PWD" -H "x-run: $run_id" -H "x-dir: $run_dir" -H "x-node: $station_id" -H "x-change: $change_id" -H "x-task: $task_id" "$SEAM_PROXY/" | sed -n 's/.*"x-code":\\["\\([0-9]*\\)"\\].*/\\1/p')
cat "$answer"; rm -f "$answer"
exit "\${code:-9}"
`;

beforeAll(() => {
  const bin = path.join(sandbox, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "cast"), FAKE_CAST, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  proxy = Bun.serve({ port: 0, idleTimeout: 120, fetch: async (req) => {
    const argv = (await req.text()).split("\n").filter(Boolean).map((l) => Buffer.from(l, "base64").toString("utf-8"));
    const h = (k: string) => req.headers.get(k) ?? "";
    const r = await onCast(argv, { run_id: h("x-run"), run_dir: h("x-dir"), station_id: h("x-node"), change_id: h("x-change"), task_id: h("x-task") }, h("x-cwd"));
    return new Response(r.out, { headers: { "x-code": String(r.code) } });
  } });
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, SEAM_PROXY: `http://127.0.0.1:${proxy.port}`, SEAM_STARTED: path.join(sandbox, "started") });
  process.argv[1] = "/usr/local/bin/cast";
});
afterEach(() => { globalThis.fetch = saved.fetch; });
afterAll(() => {
  proxy?.stop(true);
  process.env.PATH = saved.PATH;
  process.argv[1] = saved.argv1;
});

let repos = 0;
/** sit's kind of repository: straight to main, a check and a ship command of its own; the writer's edit is uncommitted. */
function checkout(conversation: string) {
  freshState();
  const n = ++repos;
  const origin = path.join(sandbox, `origin-${n}`, "github.com", "acme", "app.git"), root = path.join(sandbox, `app-${n}`);
  git(sandbox, "init", "-q", "--bare", "-b", "main", origin);
  git(sandbox, "clone", "-q", origin, root);
  git(root, "checkout", "-q", "-b", "main");
  write(root, ".codecast/workspace.toml", `[ship]\nmode = "direct"\n`);
  write(root, ".codecast/line.toml", `[line.commands]\ncheck = "test -f a.txt"\nship = "cast flow landing && git push -q origin HEAD:main && echo landed"\n`);
  write(root, ".gitignore", ".codecast/worktrees/\n");
  write(root, "a.txt", "base\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "base");
  git(root, "push", "-q", "origin", "main");
  git(root, "remote", "set-head", "origin", "main");
  write(root, "a.txt", "bad\n");
  transcript("writer", conversation, [tool(root, "Write", { file_path: path.join(root, "a.txt"), content: "bad\n" }, 0)]);
  return { origin, root };
}

for (const forTask of [false, true]) test(`a session's edits ${forTask ? "for a task" : "with no task"}: start, a finding sent back, an approve, Land, a deploy and live, each step read back from the server`, async () => {
  const w: World = await makeWorld();
  await w.run((db) => db.insert("system_config", { key: "change_enforce", value: "on", updated_at: 1 }));
  const writer = String(await w.session(w.ann, { session_id: "writer", short_id: WRITER, title: "Make a.txt good" }));
  const { origin, root } = checkout(writer);
  const task = forTask ? await w.task(w.ann, { status: "in_progress", title: "a.txt should say good" }) : null;
  await w.run((db) => db.insert("directory_team_mappings", { user_id: w.ann, path_prefix: root, team_id: w.team, auto_share: true, created_at: 1 }));
  await w.run((db) => db.insert("deploy_targets", { workspace: w.teamKey, repository: REPO, name: "web", runs: "push", live: { kind: "marker" }, policy: "press", paths: ["*.txt"], publisher_user_id: w.ann, published_at: 1, updated_at: 1 } as any));

  // ── The server: convex's own routes; only the agents behind /cli/spawn, /cli/inbox and /cli/messages are played ──
  const failures: string[] = [];
  const reviewers: string[] = [];
  const briefs: string[] = [];
  const ends: string[] = [];
  let messages = 10;
  let runId = "";
  const seen: string[] = [];
  const answer = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  const real = async (route: string, body: string) => {
    const r = await w.t.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body });
    const text = await r.text();
    // The session of a finished run goes to sleep on its machine, which nobody plays here.
    if (route !== "/cli/sessions/hibernate" && (!r.ok || /"error":/.test(text.slice(0, 200)))) failures.push(`${route} ${r.status} ${text.slice(0, 300)}`);
    return new Response(text, { status: r.status });
  };
  const post = async (route: string, body: Record<string, unknown>) => {
    const res = await real(route, JSON.stringify({ api_token: "tok_Ann", ...body }));
    const parsed = parseApiAnswer(route, res, await res.text());
    if ("failure" in parsed) throw Object.assign(new Error(parsed.failure), { status: res.status });
    if (parsed.result?.error) throw Object.assign(new Error(String(parsed.result.error?.message ?? parsed.result.error)), { status: res.status });
    return parsed.result;
  };
  /** The change as its page has it, and where that says it is. */
  const page = async (): Promise<{ change: CodeChangeDetail; at: ReturnType<typeof changeLifecycle> }> => {
    const [row] = await post("/cli/code-changes/list", { workspace: w.teamKey });
    const change: CodeChangeDetail = await post("/cli/code-changes/get", { change: row.short_id });
    return { change, at: changeLifecycle(storedChangeFacts(change, change)) };
  };
  const step = async (name: string) => {
    const { at } = await page();
    seen.push(`${name}: ${at.now.stage} ${at.now.state}, ${at.now.word}`);
  };
  const reviewer = async (n: number) => {
    const verdict = n === 1 ? "changes" : "approve";
    const head = git(wt(), "rev-parse", "HEAD");
    const note = n === 1 ? "high a.txt:1 says bad where good is meant\nNothing else stands out." : "Reads right.";
    const r = await cast(["flow", "review-verdict", "--verdict", verdict, "--head", head, "--run", runId, "--note", note], {}, root, reviewers[n - 1]);
    if (r.code !== 0) failures.push(r.out);
    await step(verdict === "changes" ? "findings filed" : "approved");
  };
  const wt = () => fs.readdirSync(path.join(root, ".codecast", "worktrees")).map((d) => path.join(root, ".codecast", "worktrees", d))[0]!;
  globalThis.fetch = (async (url: unknown, init: { body?: string }) => {
    const route = String(url).replace(/^https?:\/\/[^/]+/, "");
    if (!String(url).startsWith(SITE)) throw new Error(`nothing answers ${url} here`);
    const body = JSON.parse(init?.body || "{}");
    if (route === "/cli/spawn") {
      const id = String(await w.session(w.ann, { session_id: `reviewer-${reviewers.length + 1}`, short_id: `jx7rev${reviewers.length + 1}`, title: "Review" }));
      reviewers.push(id);
      return answer({ conversation_id: id, short_id: `jx7rev${reviewers.length}` });
    }
    if (route === "/cli/inbox") {
      const id = body.session_ids?.[0];
      const at = reviewers.indexOf(id);
      // The station is on the run once it was reported; its session then reads the change and files.
      if (at >= 0 && !judged.has(id)) { judged.add(id); await reviewer(at + 1); }
      return answer({ sessions: [{ id, work_state: "done", is_live: id === writer, is_killed: false, message_count: id === writer ? messages : 4, ...(id === writer ? {} : { thread_state_status: "done" }) }] });
    }
    if (route === "/cli/sessions/state/get") return answer(reviewers.includes(body.session) ? { state: "Reviewed", status: "done", at: Date.now() } : null);
    if (route === "/cli/messages/send") {
      if (body.to === writer) {
        if (/ is over: | stopped at /.test(body.body)) ends.push(body.body);
        else {
          briefs.push(body.body);
          await step("sent back");
          write(root, "a.txt", "good\n");
          transcript("writer", writer, [tool(root, "Write", { file_path: path.join(root, "a.txt"), content: "bad\n" }, 5_000), tool(root, "Write", { file_path: path.join(root, "a.txt"), content: "good\n" }, 0)]);
        }
      }
      messages += 3;
      return answer({ ok: true });
    }
    const res = await real(route, init.body ?? "{}");
    if (route === "/cli/workflow-runs/progress" && body.node_status === "running" && ["direct_check__check", "direct_check", "land__rebase"].includes(body.node_id)) await step(`at ${body.node_id}`);
    return res;
  }) as typeof fetch;
  serveDevices([]);
  const judged = new Set<string>();

  // ── `cast`, run here ─────────────────────────────────────────────────────────
  const deps = (cwd: string, session: string): FlowDeps => ({
    cliPost: post,
    callingSession: () => session,
    subjectSession: async () => session,
    realCwd: () => cwd,
    readWorkspace: async () => ({ kind: "team", teamId: String(w.team) }),
    directoryWorkspace: async () => ({ ws: { kind: "team", teamId: String(w.team) }, ownsDefault: true, personal: false }),
    writeWorkspace: async () => ({ kind: "team", teamId: String(w.team) }),
    requireFlows: async () => {},
  });
  async function cast(argv: string[], env: Record<string, string>, cwd: string, session = writer): Promise<{ code: number; out: string }> {
    const [group, verb] = argv;
    if (group === "flow" && verb === "landing") {
      // Land's note of the commit it is about to push, as `cast ship land` makes it.
      await post("/cli/workflow-runs/landing", { run_id: runId, repository: REPO, sha: git(cwd, "rev-parse", "HEAD") });
      await step("landing");
      return { code: 0, out: "" };
    }
    if (group === "flow" && verb === "await-deploy") {
      await step("on main");
      const sha = git(origin, "rev-parse", "main");
      const deploy = await w.run((db) => db.insert("deploys", { short_id: "dp-1", workspace: w.teamKey, team_id: w.team, target: "web", status: "running", trigger: "outside", source: "test", repository: REPO, sha, event_ids: [], carries: [], created_at: Date.now(), updated_at: Date.now() } as any));
      await step("deploying");
      await w.run((db) => db.patch(deploy, { status: "live", live_at: Date.now(), updated_at: Date.now() }));
      return { code: 0, out: "Live: web runs it.\n" };
    }
    const program = new Command().exitOverride();
    registerFlowCommands(program, deps(cwd, session));
    const lines: string[] = [];
    const say = (...a: unknown[]) => void lines.push(a.join(" "));
    const was = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    const now = { log: console.log, error: console.error };
    let code: number | null = null;
    for (const [k, v] of Object.entries(env)) if (v) process.env[k] = v;
    console.log = say;
    console.error = say;
    process.exit = ((c?: number) => { code ??= c ?? 0; throw new Error("exit"); }) as typeof process.exit;
    try {
      await program.parseAsync(["node", "cast", ...argv]).catch((e: Error) => { if (code === null) { code = 1; lines.push(String(e.stack)); } });
    } finally {
      Object.assign(console, now);
      process.exit = saved.exit;
      for (const [k, v] of Object.entries(was)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    }
    return { code: code ?? 0, out: lines.join("\n") + (lines.length ? "\n" : "") };
  }
  onCast = cast;

  // ── The start ────────────────────────────────────────────────────────────────
  const start = await cast(["flow", "run", "change", "--title", "Make a.txt good", ...(task ? ["--task", await w.ref(task)] : [])], {}, root);
  if (start.code !== 0) throw new Error(`the start failed (${start.code}): ${start.out}\n${failures.join("\n")}`);
  // `cast workflow run`, as index.ts does it: push the graph, make the run, and hand its names to the runner.
  const argv = fs.readFileSync(process.env.SEAM_STARTED!, "utf-8").split("\x1f");
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  expect([flag("--change-id"), flag("--task")]).toEqual(["chg-1", task ? await w.ref(task) : undefined]);
  const graph = parseWorkflowSource(BUILTIN_WORKFLOW_TEMPLATES.change);
  const { nodes, edges, stack } = graphToPushPayload(graph);
  const pushed = await post("/cli/workflows/upsert", { name: graph.name, label: graph.label ?? "", slug: "change", goal: graph.goal, source: BUILTIN_WORKFLOW_TEMPLATES.change, nodes, edges, stack });
  const made = await createRun(post, { workflow_name: graph.name, workflow_goal: graph.goal, workflow_id: pushed.id, workflow_version_id: pushed.version_id, task_id: flag("--task"), project_path: root, spawner_session: writer }, { change: flag("--change-id"), facts: readFacts(flag("--change-facts")) });
  runId = made.result.run_id;
  expect(made).toMatchObject({ changeId: "chg-1" });
  const first = await page();
  expect(first.change).toMatchObject({ short_id: "chg-1", workspace: w.teamKey, title: "Make a.txt good", source: "session", repository: REPO });
  expect(first.change.writer).toMatchObject({ conversation_id: writer });
  expect(first.change.runs.map((r: any) => r._id)).toEqual([runId]);
  // No task is made for a change that names none, and one that names one is linked to it.
  const tasks = async () => (await w.run((db) => db.query("tasks").collect())) as any[];
  expect((await tasks()).map((t) => String(t._id))).toEqual(task ? [String(task)] : []);
  expect(first.change.task).toEqual(task ? expect.objectContaining({ short_id: await w.ref(task) }) : null);
  await step("started");

  // ── The run ──────────────────────────────────────────────────────────────────
  console.log = process.env.SHOW_RUN ? saved.log : () => {};
  let ended: string;
  try {
    ended = await runWorkflow(graph, { cwd: root, changeId: made.changeId!, ...(made.taskId ? { taskId: made.taskId } : {}), runId, runSession: made.result.primary_conversation_id, apiToken: "tok_Ann", convexSiteUrl: SITE, pollIntervalMs: 1 }) as unknown as string;
  } finally {
    console.log = saved.log;
  }
  await step("over");
  expect(failures).toEqual([]);
  expect(ended).toBe("completed");
  expect(seen).toEqual([
    "started: work active, starting",
    "at direct_check: check active, checking",
    "findings filed: check active, reviewing",
    "sent back: check back, fixing",
    "at direct_check: check active, checking",
    "approved: check active, reviewing",
    "at land__rebase: land active, landing",
    "landing: land active, landing",
    "on main: deploy waiting, not live yet",
    "deploying: deploy active, deploying",
    "over: live done, live",
  ]);

  // ── What it left ─────────────────────────────────────────────────────────────
  const { change } = await page();
  const main = git(origin, "rev-parse", "main");
  expect(git(origin, "show", "main:a.txt")).toBe("good");
  expect(change).toMatchObject({ short_id: "chg-1", branch: "codecast/change-chg-1", landed_sha: main });
  expect(change.landed_shas).toContain(main);
  expect(change.reach!.targets.map((t) => [t.target, t.state])).toEqual([["web", "live"]]);
  // The writer was sent the reviewer's own words once, and told once that it is live.
  expect(briefs).toHaveLength(1);
  expect(briefs[0]).toContain("a.txt:1 says bad where good is meant");
  expect(ends).toHaveLength(1);
  expect(ends[0]).toMatch(/^The Ship run on chg-1 is over: Live: web runs it\./);
  // Both verdicts are on the run and their notes on the change, with the finding beside them; no task was made to carry any of it.
  const run: any = await w.row(runId);
  expect(run.review_verdict).toMatchObject({ verdict: "ship", node_id: "direct_review" });
  expect(change.notes.filter((n) => n.kind === "review").map((n) => n.text)).toEqual(["Reads right.", expect.stringContaining("Nothing else stands out.")]);
  expect(change.findings.map((f) => [f.file_path, f.line_number])).toEqual([["a.txt", 1]]);
  expect(await tasks()).toHaveLength(task ? 1 : 0);
  // The task is done by its landed change. It has the reviewer's words to read, and the verdict stays on the run (rule 17).
  if (task) {
    const [done] = await tasks();
    expect(done).toMatchObject({ status: "done", landed: { sha: main } });
    expect(done.review_verdict).toBeUndefined();
    const said = (await w.run((db) => db.query("task_comments").collect())) as any[];
    expect(said.filter((c) => c.comment_type === "review").map((c) => c.text)).toEqual([expect.stringContaining("Nothing else stands out."), "Reads right."]);
  }
}, 240_000);
