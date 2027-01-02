// `cast flow run` whole, on a real repository with a fake `cast` for what it spawns and a fake server
// (flowCommand.change.test.ts, flowCommand.changeSession.test.ts).
import { afterEach, beforeEach } from "bun:test";
import { Command } from "commander";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerFlowCommands, type FlowDeps } from "./flowCommand";
import { spawnSync } from "./proc.js";
import { pointCodecastDir } from "./test-helpers/codecastDir";
import { sandbox, tool, transcript, useSandbox } from "./workflow/carry.testkit";
import { serveDevices } from "./workflow/devices.testkit";
import { writeTaskPulse } from "./taskPulse";

/** The person's other machines. A test that names none has no server to ask. */
export const setDevices = serveDevices;

export const T = 120_000;
// What the command spawns. A run starts unless $STATE/run-fails says it does not.
const FAKE_CAST = `#!/bin/bash
printf '%s\\x1f' "$@" >> "$STATE/calls"; printf '\\x1e' >> "$STATE/calls"
case "$1 $2" in
  "task create") echo x >> "$STATE/tasks"; echo "Created ct-$((500 + $(wc -l < "$STATE/tasks"))): $3" ;;
  "ws acquire") [ -e ".codecast/worktrees/$3" ] && { git -C ".codecast/worktrees/$3" checkout -q "$5"; echo '{"state":"ready"}'; exit 0; }
    git worktree add -q ".codecast/worktrees/$3" "$5" && echo '{"state":"ready"}' ;;
  "workflow run") [ -e "$STATE/run-fails" ] && { echo "Error: no room" >&2; exit 1; }
    change=null; want=; for a in "$@"; do [ "$want" = --change-id ] && change="\\"$a\\""; want="$a"; done
    echo "{\\"run_id\\":\\"run_1\\",\\"change\\":$change}" ;;
esac
`;

export const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return String(r.stdout).trim();
};
export const flowSource = (takes: string, script: string) => `digraph ship_now {
  graph [kind="line", label="Ship now", takes="${takes}"]
  start [shape=Mdiamond]
  check [label="Check", shape=parallelogram, script="${script}"]
  exit [shape=Msquare]
  start -> check -> exit
}
`;

export let dir = "";
/** A world of its own for each test of the calling file. */
export function useFlowWorld(): void {
  const saved = Object.fromEntries(["PATH", "STATE", "CODECAST_DIR", "CODECAST_FLOWS_CACHE"].map((k) => [k, process.env[k]]));
  const argv1 = process.argv[1]!, fetchWas = globalThis.fetch;
  useSandbox();
  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "flow-change-")));
    for (const d of ["bin", "state", "config", "cache"]) fs.mkdirSync(path.join(dir, d));
    fs.writeFileSync(path.join(dir, "bin", "cast"), FAKE_CAST, { mode: 0o755 });
    Object.assign(process.env, { PATH: `${dir}/bin:${saved.PATH}`, STATE: `${dir}/state`, HOME: sandbox, CODECAST_FLOWS_CACHE: `${dir}/cache` });
    pointCodecastDir(path.join(dir, "config"));
    // Run as the installed cast, so what it spawns is the one on PATH (castInvocation.ts).
    process.argv[1] = "/usr/local/bin/cast";
  });
  afterEach(() => {
    globalThis.fetch = fetchWas;
    process.argv[1] = argv1;
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

/** A checkout of a bare origin with the ship-now flow and `branch` a commit ahead of main. */
export function repo(o: { takes?: string; script?: string; branch?: string; files?: Record<string, string> } = {}): string {
  const root = path.join(dir, "repo");
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", path.join(dir, "origin.git")]);
  spawnSync("git", ["clone", "-q", path.join(dir, "origin.git"), root]);
  git(root, "checkout", "-q", "-b", "main");
  const files = { ".codecast/flows/ship-now.cast": flowSource(o.takes ?? "change,branch", o.script ?? "echo $run_ref"), "README.md": "repo\n", ...o.files };
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }
  git(root, "add", "-A");
  git(root, "commit", "-qm", "first");
  git(root, "push", "-q", "origin", "main");
  git(root, "remote", "set-head", "origin", "main");
  git(root, "checkout", "-q", "-b", o.branch ?? "feature");
  fs.writeFileSync(path.join(root, "new.txt"), "new\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "add new.txt\n\nCodecast-Session: jx7wrtr");
  git(root, "checkout", "-q", "main");
  return root;
}

/** Session `agent` (conversation `conv`) wrote `file` in the checkout, uncommitted, bound to `task` when one is named. */
export function sessionEdits(root: string, agent: string, conv: string, file: string, task?: string): void {
  fs.writeFileSync(path.join(root, file), `${file}\n`);
  transcript(agent, conv, [tool(root, "Write", { file_path: path.join(root, file), content: `${file}\n` }, 0)]);
  if (task) writeTaskPulse(agent, task);
}

const NO_ROUTE = "this codecast server has no /cli/code-changes/resolve route — it needs a newer deployment";
export type Server = { session?: string; old?: boolean; change?: Record<string, unknown>; tasks?: Record<string, object>; resolve?: (body: any) => object; refuse?: { message: string; status: number } };

/** `cast flow <args>` in `cwd`; `asked` is what the server was sent, `casts` what the command spawned. */
export async function castFlow(cwd: string, args: string[], server: Server = {}) {
  const asked: Array<{ route: string; body: any }> = [];
  const tasks: Record<string, object> = { "ct-501": { short_id: "ct-501", title: "a carrier", status: "open" }, ...server.tasks };
  const deps: FlowDeps = {
    cliPost: async (route, body) => {
      asked.push({ route, body });
      if (route === "/cli/workflows/pool") return { flows: [], default_flow: null };
      if (route === "/cli/work/get") return tasks[body.short_id ?? body.id] ?? null;
      if (route === "/cli/workflow-runs/list") return { runs: [] };
      if (route === "/cli/workflow-runs/live-on-device") return { run_ids: [], runs: [] };
      if (route === "/cli/workflow-runs/placement") return {};
      if (route === "/cli/inbox") return { sessions: [] };
      if (route.startsWith("/cli/code-changes/")) {
        if (server.old) throw new Error(NO_ROUTE);
        if (route.endsWith("/resolve") && server.refuse) throw Object.assign(new Error(server.refuse.message), { status: server.refuse.status });
        if (route.endsWith("/resolve") && server.resolve) return server.resolve(body);
        if (route.endsWith("/resolve")) return { short_id: "chg-7", change_id: "c7", workspace: "team:dir", made: true, landed: false };
        if (route.endsWith("/get")) return { short_id: "chg-7", title: "Add new.txt", source: "branch", task: null, runs: [], notes: [], repository: "o/r", ...server.change };
        if (route.endsWith("/list")) return [];
      }
      return {};
    },
    callingSession: () => server.session,
    subjectSession: async () => server.session,
    realCwd: () => cwd,
    readWorkspace: async () => ({ kind: "team", teamId: "dir" }),
    directoryWorkspace: async () => ({ ws: { kind: "team", teamId: "dir" }, ownsDefault: true, personal: false }),
    writeWorkspace: async () => ({ kind: "team", teamId: "dir" }),
    requireFlows: async () => {},
  };
  const program = new Command().exitOverride();
  registerFlowCommands(program, deps);
  const log = path.join(dir, "state", "calls");
  fs.rmSync(log, { force: true });
  const lines: string[] = [];
  const say = (...a: unknown[]) => void lines.push(a.join(" "));
  const was = { log: console.log, error: console.error, exit: process.exit };
  let code = null as number | null;
  console.log = say;
  console.error = say;
  process.exit = ((c?: number) => { code = c ?? 0; throw new Error("exit"); }) as typeof process.exit;
  try {
    await program.parseAsync(["node", "cast", "flow", ...args]).catch((e: Error) => { if (code === null) throw e; });
  } finally {
    console.log = was.log;
    console.error = was.error;
    process.exit = was.exit;
  }
  const casts = fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\x1e").filter(Boolean).map((l) => l.split("\x1f").slice(0, -1)) : [];
  const started = casts.find((c) => c[0] === "workflow" && c[1] === "run");
  const flag = (name: string) => (started?.includes(name) ? started[started.indexOf(name) + 1] : undefined);
  return { code, said: lines.join("\n").replace(/\x1b\[[0-9;]*m/g, ""), casts, started, flag, carriers: casts.filter((c) => c[1] === "create"), resolved: asked.filter((a) => a.route.endsWith("/resolve")).map((a) => a.body) };
}

/** What the start told the run of its change. */
export const factsOf = (r: { flag: (n: string) => string | undefined }) => JSON.parse(r.flag("--change-facts") ?? "null");
