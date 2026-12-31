// `cast workflow run-daemon` on a run answered Ship at a card station its flow dropped (ct-117625), with the real
// `cast flow run` it starts: one fresh run of today's flow is registered on the same task and branch, for this
// machine's daemon. The run was started from a worktree cut before the flow was rewritten, whose copy, like the graph
// the run holds, still has the station: it must not land by that one. Real git with a bare origin, a stub backend.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const MAIN = path.join(import.meta.dir, "../main.ts");
const DEVICE_MODULE = path.join(import.meta.dir, "../remote/device.ts");
const BUILDER = "jx7lllllllllllllllllllllllllllll";
const BRANCH = "codecast/change-ct-901";
const FLOW = `digraph change {
  graph [label="Change", kind="line", takes="task,branch", on_failure=stop]
  start [shape=Mdiamond]
  drive [label="Drive the landing", shape=parallelogram, script="true"]
  exit [shape=Msquare]
  start -> drive -> exit
}
`;

const OLD_FLOW = FLOW.replace(`drive [label="Drive the landing", shape=parallelogram, script="true"]`, `land__card__decide [shape=hexagon, label="Decide"]
  old_merge [label="Merge the old way", shape=parallelogram, script="touch $MERGED_THE_OLD_WAY"]
  stopped [shape=parallelogram, script="false"]`).replace("start -> drive -> exit", `start -> land__card__decide
  land__card__decide -> old_merge [label="[S] Ship"]
  land__card__decide -> stopped [label="[D] Drop"]
  old_merge -> exit
  stopped -> exit`);

test("an answered Ship starts one fresh run of today's flow, however often the resume is swept", async () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gone-station-")));
  const repo = path.join(home, "repo");
  const oldWay = path.join(home, "merged-the-old-way");
  const env = { MERGED_THE_OLD_WAY: oldWay, PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", path.join(home, "origin.git")], { env });
  execFileSync("git", ["clone", "-q", path.join(home, "origin.git"), repo], { env, stdio: "ignore" });
  git("switch", "-qc", "main");
  fs.mkdirSync(path.join(repo, ".codecast", "flows"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".codecast", "flows", "change.cast"), OLD_FLOW);
  git("add", "-A"); git("commit", "-qm", "base");
  const tree = path.join(home, "tree");
  git("worktree", "add", "-q", "-b", "older", tree);
  fs.writeFileSync(path.join(repo, ".codecast", "flows", "change.cast"), FLOW);
  git("add", "-A"); git("commit", "-qm", "rewrite the flow"); git("push", "-q", "origin", "main"); git("remote", "set-head", "origin", "main");
  git("switch", "-qc", BRANCH);
  fs.writeFileSync(path.join(repo, "a.txt"), "the change\n");
  git("add", "-A"); git("commit", "-qm", "change"); git("switch", "-q", "main");
  const runDir = path.join(repo, ".git", "cast-line", "change-ct-901");

  const posts: Array<{ route: string; body: any }> = [];
  let device = "";
  const old: any = {
    _id: "run-old", status: "running", created_at: 1000, current_node_id: "land__card__decide", gate_node_id: "land__card__decide", gate_decision_id: "dec-1", gate_response: "S",
    gate_choices: [{ key: "S", label: "[S] Ship", target: "a" }, { key: "D", label: "[D] Drop", target: "b" }], project_path: tree, task_short_id: "ct-901", team_id: "team1", primary_conversation_id: "conv_run",
    node_statuses: [{ node_id: "start", status: "completed", completed_at: 1 }],
  };
  const created: any[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const route = new URL(req.url).pathname;
      const body: any = await req.json().catch(() => ({}));
      posts.push({ route, body });
      if (route === "/cli/workflow-runs/get") return Response.json({ run: { ...old, runner_device: device }, workflow: { name: "change", slug: "change", source: OLD_FLOW, nodes: [], edges: [], origin: { device_id: device, root: tree, file: ".codecast/flows/change.cast" } } });
      if (route === "/cli/workflow-runs/progress") { if (body.run_status) old.status = body.run_status; return Response.json({ ok: true }); }
      if (route === "/cli/workflow-runs/list") return Response.json({ runs: [...created, { ...old, gate_decision_short_id: "sd-7719", gate_answer: "Ship: it goes live" }] });
      if (route === "/cli/workflow-runs/create") { created.push({ _id: "run-new", status: "pending", created_at: 2000 }); return Response.json({ run_id: "run-new", primary_conversation_id: "conv_new" }); }
      if (route === "/cli/workflow-runs/live-on-device") return Response.json({ runs: [] });
      if (route === "/cli/work/get") return Response.json({ short_id: "ct-901", title: "A change", status: "in_review", team_id: "team1" });
      if (route === "/cli/inbox") return Response.json({ sessions: [{ id: BUILDER }] });
      if (route === "/cli/workflows/pool") return Response.json({ flows: [], default_flow: null });
      if (route === "/cli/workflows/upsert") return Response.json({ id: "wf-1", version_id: "v-1" });
      if (/teams|workspace|roster/.test(route)) return Response.json({ teams: [{ _id: "team1", name: "Acme", features: { line: true, org: true } }], active_team_id: "team1" });
      return Response.json({ ok: true });
    },
  });
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, "change.json"), JSON.stringify({ source: "session", worktree: "change-ct-901", branch: BRANCH, session: BUILDER.slice(0, 7), conversation: BUILDER, paths: ["a.txt"] }));
  try {
    device = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `console.log((await import(${JSON.stringify(DEVICE_MODULE)})).deviceId())`], { cwd: home, env }).stdout.toString().trim();
    const sweep = async () => {
      const child = Bun.spawn([process.execPath, "--no-env-file", MAIN, "workflow", "run-daemon", "run-old"], { cwd: tree, env, stdout: "pipe", stderr: "pipe", timeout: 50_000, killSignal: "SIGKILL" });
      return (await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])).slice(1).join("\n");
    };
    await sweep();
    await sweep();
    expect(fs.existsSync(oldWay)).toBe(false);
    const started = posts.filter((p) => p.route === "/cli/workflow-runs/create");
    expect(started).toHaveLength(1);
    expect(started[0].body).toMatchObject({ workflow_name: "change", task_id: "ct-901", project_path: tree, spawner_session: BUILDER, detach: true, run_on_device: device });
    expect(JSON.parse(fs.readFileSync(path.join(runDir, "change.json"), "utf-8"))).toMatchObject({ source: "branch", branch: BRANCH, conversation: BUILDER, tip: git("rev-parse", BRANCH) });
    const ended = posts.findIndex((p) => p.route === "/cli/workflow-runs/progress" && p.body.run_status === "failed");
    expect(ended).toBeLessThan(posts.indexOf(started[0]));
    const notes = posts.filter((p) => p.route === "/cli/work/comment");
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toMatchObject({ short_id: "ct-901", comment_type: "note" });
    // Today's graph is what the fresh run pushed; the worktree's older copy is never published over it.
    expect(posts.filter((p) => p.route === "/cli/workflows/upsert").map((p) => p.body.nodes.some((n: any) => n.id === "land__card__decide"))).toEqual([false]);
    expect(notes[0].body.text).toContain("sd-7719 was answered: Ship: it goes live");
  } finally {
    server.stop(true);
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 110_000);
