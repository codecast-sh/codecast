// A process's arguments are readable by every account on the machine, so the
// installed scripts hand curl their secrets on a file descriptor. Runs the real
// scripts and the real curl behind a shim that records the arguments it was given.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, whichBin } from "./proc.js";
import { CODECAST_STATUS_HOOK } from "./statusHook.js";
import { CODECAST_STATUSLINE_HOOK } from "./statuslineHook.js";
import { USER_PROMPT_HOOK } from "./userPromptHook.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-secret-"));
const state = path.join(dir, "state");
const bin = path.join(dir, "bin");
const argvLog = path.join(dir, "argv.log");
const token = randomBytes(32).toString("hex");
const launch = randomBytes(16).toString("hex");
const seen: Array<{ url: URL; headers: http.IncomingHttpHeaders; body: string }> = [];
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => { seen.push({ url: new URL(req.url!, "http://x"), headers: req.headers, body }); res.end(); });
});

beforeAll(async () => {
  for (const d of [state, bin]) fs.mkdirSync(d);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  fs.writeFileSync(path.join(state, "hook-port"), `${(server.address() as { port: number }).port}\n`);
  fs.writeFileSync(path.join(state, "hook-token"), token, { mode: 0o600 });
  fs.writeFileSync(path.join(state, "config.json"), JSON.stringify({ agent_permission_modes: { claude: "default" } }));
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/sh\nprintf '%s\\n' "$@" >>'${argvLog}'\nexec '${whichBin("curl")}' "$@"\n`, { mode: 0o755 });
});
beforeEach(() => { seen.length = 0; fs.writeFileSync(argvLog, ""); });
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

function run(shell: string, script: string, payload: object): Promise<void> {
  const file = path.join(dir, "script.sh");
  fs.writeFileSync(file, script);
  return new Promise((resolve, reject) => {
    const child = spawn(shell, [file], {
      env: { ...process.env, HOME: dir, CODECAST_DIR: state, CODECAST_SDK_SESSION: "", CODECAST_LAUNCH_TOKEN: launch, PATH: `${bin}:${process.env.PATH}` },
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.once("error", reject);
    child.once("close", () => resolve());
    child.stdin!.end(JSON.stringify(payload));
  });
}

const session_id = "33333333-3333-4333-8333-333333333333";
const cases: Array<[string, string, string, object]> = [
  ["status", "bash", CODECAST_STATUS_HOOK, { session_id, hook_event_name: "Stop" }],
  ["prompt", "bash", USER_PROMPT_HOOK, { session_id, hook_event_name: "UserPromptSubmit", prompt: "hi" }],
  ["permission", "bash", CODECAST_STATUS_HOOK, { session_id, hook_event_name: "PermissionRequest", permission_mode: "default", tool_name: "Bash", tool_input: { command: "ls" } }],
  ["statusline", "sh", CODECAST_STATUSLINE_HOOK, { session_id, rate_limits: { five_hour: { used_percentage: 10, resets_at: 4102444800 }, seven_day: { used_percentage: 20, resets_at: 4102444800 } } }],
];

describe("secrets reach the daemon and never curl's arguments", () => {
  test.each(cases)("%s", async (name, shell, script, payload) => {
    await run(shell, script, payload);
    const argv = fs.readFileSync(argvLog, "utf8");
    expect(argv).toContain("127.0.0.1");
    expect(argv).not.toContain(token);
    expect(argv).not.toContain(launch);
    const post = seen.at(-1)!;
    expect(post.headers.authorization).toBe(`Bearer ${token}`);
    if (name === "permission") {
      expect(post.headers["x-codecast-launch-token"]).toBe(launch);
      expect(JSON.parse(post.body).tool_name).toBe("Bash");
    } else if (name === "statusline") expect(JSON.parse(post.body).session_id).toBe(session_id);
    else expect(post.url.searchParams.get("launch_token")).toBe(launch);
  }, 30_000);
});
