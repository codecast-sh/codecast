// The session a Vault call names is its own process's. The real CLI runs against a stand-in backend, in a folder with another session's transcript.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProjectDirName } from "../projectPathResolver.js";
import { vaultSession } from "./vaultSession.js";

const OTHER = "11111111-1111-4111-8111-111111111111";
const OWN = "22222222-2222-4222-8222-222222222222";

describe("vaultSession", () => {
  const none = () => null;
  test("the environment's session, else the one the agent above was started with, else none", () => {
    expect(vaultSession({ CODEX_THREAD_ID: OWN }, none)).toBe(OWN);
    expect(vaultSession({}, () => ({ args: `claude --session-id ${OWN}` }))).toBe(OWN);
    expect(vaultSession({}, () => ({ args: "opencode -s ses_0123456789ab" }))).toBe("ses_0123456789ab");
    expect(vaultSession({}, () => ({ args: "claude --model opus" }))).toBeNull();
    expect(vaultSession({}, none)).toBeNull();
  });
  test("a sandbox or a flag in an id's place is no session", () => {
    for (const args of ["codex -s danger-full-access", "codex -s workspace-write resume", "claude --resume --dangerously-skip-permissions"]) {
      expect(vaultSession({}, () => ({ args }))).toBeNull();
    }
    expect(vaultSession({}, () => ({ args: `codex -s danger-full-access --session ${OWN}` }))).toBe(OWN);
  });
});

describe("cast vault get in a folder with another session", () => {
  let home = "", cwd = "", server: ReturnType<typeof Bun.serve>;
  const asked: any[] = [];
  beforeAll(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vault-session-")));
    cwd = path.join(home, "work");
    const project = path.join(home, ".claude", "projects", claudeProjectDirName(cwd));
    fs.mkdirSync(cwd); fs.mkdirSync(project, { recursive: true }); fs.mkdirSync(path.join(home, ".codecast"));
    fs.writeFileSync(path.join(project, `${OTHER}.jsonl`), "{}\n");
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
      if (new URL(req.url).pathname !== "/cli/vault/read") return Response.json({});
      asked.push({ ...(await req.json()) as object, device: req.headers.get("x-codecast-device"), trigger: req.headers.get("x-codecast-trigger") });
      return Response.json({ secrets: [{ id: "x", short_id: "sec-4", name: "stripe-test", kind: "key", payload: { value: "v" } }] });
    } });
    fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "7".repeat(64), convex_url: `http://127.0.0.1:${server.port}`, user_id: "u" }));
  });
  afterAll(() => { server.stop(true); fs.rmSync(home, { recursive: true, force: true }); });

  let runs = 0;
  const get = async (env: Record<string, string>) => {
    asked.length = 0;
    const out = path.join(home, `run-${++runs}`);
    // The first shell exits at once, so no agent running this test is above the command.
    const p = Bun.spawn(["sh", "-c", '( "$@" >"$OUT.out" 2>"$OUT.err"; echo >"$OUT.done" ) &', "sh", process.execPath, path.join(import.meta.dir, "..", "index.ts"), "vault", "get", "stripe-test"], {
      cwd, env: { PATH: process.env.PATH!, HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_NO_AUTO_UPDATE: "1", CODECAST_NO_AUTOSTART: "1", OUT: out, ...env }, stdout: "ignore", stderr: "ignore",
    });
    await p.exited;
    while (!fs.existsSync(`${out}.done`)) await Bun.sleep(50);
    expect({ asked: asked.length, err: asked.length ? "" : fs.readFileSync(`${out}.err`, "utf8") }).toEqual({ asked: 1, err: "" });
    return asked[0];
  };
  test("a process with no session names none", async () => { expect((await get({})).conversation).toBeUndefined(); }, 60_000);
  test("a process with a session names its own", async () => { expect((await get({ CLAUDE_CODE_SESSION_ID: OWN })).conversation).toBe(OWN); }, 60_000);
  test("a read says its machine, and its trigger under one", async () => {
    expect(await get({ CODECAST_TRIGGER_ID: "tr-7" })).toMatchObject({ device: expect.stringMatching(/^[0-9a-f]{16}$/), trigger: "tr-7" });
    expect((await get({})).trigger).toBeNull();
  }, 60_000);
});
