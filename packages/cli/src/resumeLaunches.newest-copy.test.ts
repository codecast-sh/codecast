import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "./proc.js";
import { writeClaudeCodeSession } from "./jsonlGenerator.js";
import { claudeProjectDirName } from "./projectPathResolver.js";
import { resolveLocalSession } from "./remote/localSession.js";
import { personEnv } from "./sessionIdentity.js";

// The resumes a person types, run as the real command against a stub server and a stand-in claude that opens a session
// as Claude does: the transcript in its own folder's project dir, however old. (The daemon's: daemon.resume-newer-copy.)

const SESSION = "5b0c7f0e-1d1b-4d0a-9d55-0f6f0b6d7a11";
const DAY = 86_400_000;
let home: string, app: string, moved: string;
let server: ReturnType<typeof Bun.serve>;
let asked: string[];
let projectPath: string, sessionId: string;

const transcript = (cwd: string, config = ".claude") => path.join(home, config, "projects", claudeProjectDirName(cwd), `${SESSION}.jsonl`);
function write(cwd: string, content: string, daysAgo: number, config?: string) {
  const file = transcript(cwd, config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "user", cwd, message: { role: "user", content } }) + "\n");
  const at = new Date(Date.now() - daysAgo * DAY);
  fs.utimesSync(file, at, at);
}

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-resume-newest-")));
  [app, moved] = ["app", "moved"].map((name) => path.join(home, name));
  for (const dir of [app, moved, path.join(home, "bin"), path.join(home, ".codecast")]) fs.mkdirSync(dir);
  projectPath = app;
  sessionId = SESSION;
  asked = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const route = new URL(req.url).pathname;
      asked.push(route);
      if (route === "/cli/sessions") return Response.json({ conversations: [{ conversation_id: "conv1", session_id: sessionId, title: "t", agent_type: "claude_code", project_path: projectPath }] });
      return Response.json(route.startsWith("/api/") ? { status: "success", value: null } : {});
    },
  });
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  const slug = path.join(import.meta.dir, "projectPathResolver.ts");
  fs.writeFileSync(path.join(home, "bin", "claude.ts"), `
    import * as fs from "node:fs";
    import { claudeProjectDirName } from ${JSON.stringify(slug)};
    const id = process.argv[process.argv.indexOf("--resume") + 1];
    const file = (process.env.CLAUDE_CONFIG_DIR || ${JSON.stringify(path.join(home, ".claude"))}) + "/projects/" + claudeProjectDirName(process.cwd()) + "/" + id + ".jsonl";
    fs.writeFileSync(${JSON.stringify(path.join(home, "args"))}, process.argv.slice(2).join(" "));
    fs.writeFileSync(${JSON.stringify(path.join(home, "opened"))}, fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "nothing in its own folder");
  `);
  fs.writeFileSync(path.join(home, "bin", "claude"), `#!/bin/sh\nexec "${process.execPath}" "${path.join(home, "bin", "claude.ts")}" "$@"\n`, { mode: 0o755 });
});
afterEach(() => {
  void server.stop(true);
  fs.rmSync(home, { recursive: true, force: true });
});

/** Runs cast in `cwd`; what claude opened is null when it never started. */
async function cast(args: string[], cwd: string, extraEnv: Record<string, string> = {}) {
  const { CLAUDE_CONFIG_DIR: _own, ...env } = personEnv(process.env);
  const child = spawn(process.execPath, [path.join(import.meta.dir, "index.ts"), ...args], {
    cwd,
    env: { ...env, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_CWD: cwd, CODECAST_NO_AUTOSTART: "1", CODECAST_TELEMETRY_DISABLED: "1", NO_COLOR: "1", PATH: `${path.join(home, "bin")}:${process.env.PATH}`, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { out += d; });
  const code = await new Promise<number | null>((done) => child.on("close", done));
  const opened = path.join(home, "opened");
  return { code, out, opened: fs.existsSync(opened) ? fs.readFileSync(opened, "utf8") : null };
}

describe.each([["cast resume", ["resume", SESSION]], ["cast exec --resume", ["exec", "--resume", SESSION, "go on"]]])("%s", (_, args) => {
  test("opens the newest transcript, not the old copy in its folder", async () => {
    write(app, "old copy", 3);
    write(moved, "three days on", 0);
    const r = await cast(args, app);
    expect(r.opened, r.out).toContain("three days on");
    expect(r.code).toBe(0);
    expect(fs.readFileSync(transcript(moved), "utf8")).toContain("three days on");
  }, 60_000);

  test("puts the newest in the config dir CLAUDE_CONFIG_DIR names, which Claude reads", async () => {
    write(app, "old copy", 3, ".claude-work");
    write(moved, "three days on", 0, ".claude-work");
    const r = await cast(args, app, { CLAUDE_CONFIG_DIR: path.join(home, ".claude-work") });
    expect(r.opened, r.out).toContain("three days on");
    expect(fs.existsSync(transcript(app))).toBe(false);
  }, 60_000);

  test("opens the newest through a symlink to the folder, which Claude names by its real path", async () => {
    const link = path.join(home, "link");
    fs.symlinkSync(app, link);
    projectPath = link;
    write(app, "old copy", 3);
    write(moved, "three days on", 0);
    const r = await cast(args, link);
    expect(r.opened, r.out).toContain("three days on");
    expect(fs.existsSync(transcript(link))).toBe(false);
  }, 60_000);

  test.skipIf(process.getuid?.() === 0)("says so and does not start when the newest cannot be copied over an older one", async () => {
    write(app, "old copy", 3);
    write(moved, "three days on", 0);
    fs.chmodSync(path.dirname(transcript(app)), 0o555);
    const r = await cast(args, app);
    fs.chmodSync(path.dirname(transcript(app)), 0o755);
    expect(r.code).toBe(1);
    expect(r.opened).toBeNull();
    expect(r.out).toContain("its newest transcript could not be copied");
  }, 60_000);
});

test("cast resume uses a full transcript from another folder instead of rebuilding the session from the server", async () => {
  write(moved, "the only copy", 1);
  const r = await cast(["resume", SESSION], app);
  expect(r.opened, r.out).toContain("the only copy");
  expect(r.out).not.toContain("Reconstituting");
}, 60_000);

test("cast resume in the current folder, when the session's is not here, opens the newest there", async () => {
  projectPath = path.join(home, "gone");
  write(app, "old copy", 3);
  write(moved, "three days on", 0);
  expect((await cast(["resume", SESSION], app)).opened).toContain("three days on");
}, 60_000);

test.each(["here", "gone"])("cast resume of a subagent session keeps its model and effort when its folder is %s", async (where) => {
  sessionId = "agent-0a1b2c3d";
  projectPath = where === "here" ? app : path.join(home, "gone");
  const file = path.join(path.dirname(transcript(projectPath)), `${sessionId}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    { type: "user", sessionId, cwd: projectPath, message: { role: "user", content: "go" } },
    { type: "assistant", sessionId, cwd: projectPath, message: { role: "assistant", model: "claude-opus-4-8", content: [{ type: "text", text: "ok" }] } },
    { type: "system", sessionId, cwd: projectPath, content: "<local-command-stdout>Set effort level to high</local-command-stdout>" },
  ].map((line) => JSON.stringify(line)).join("\n") + "\n");
  const r = await cast(["resume", sessionId], app);
  const started = fs.readFileSync(path.join(home, "args"), "utf8");
  expect(started, r.out).toContain("--model opus");
  expect(started, r.out).toContain("--effort high");
}, 60_000);

test("a move takes the newest transcript, also when only an older one names a folder that is here", () => {
  write(app, "old copy", 3);
  write(moved, "three days on", 0);
  const projects = path.join(home, ".claude", "projects");
  expect(resolveLocalSession(SESSION, projects)).toMatchObject({ cwd: moved, jsonlPath: transcript(moved) });
  fs.rmSync(moved, { recursive: true });
  expect(resolveLocalSession(SESSION, projects)).toMatchObject({ cwd: app, jsonlPath: transcript(moved) });
});

test("a transcript rebuilt from the server goes where Claude reads it too", () => {
  const own = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(home, ".claude-work");
  try {
    expect(writeClaudeCodeSession("{}\n", SESSION, app).filePath).toBe(transcript(app, ".claude-work"));
  } finally {
    if (own === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = own;
  }
});
