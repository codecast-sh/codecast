// The tmux sessions an agent opened for its own long programs (its side
// sessions), through the daemon's real commands on a real tmux server. A stop
// that continues the session leaves them running; a deliberate end takes them.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { assertIsolatedTmux, killIsolatedTmuxServer } from "./test-helpers/isolatedTmuxServer.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { stillRunning } from "./test-helpers/processLiveness.js";
import { spawnSync } from "./proc.js";
import { defaultConfigDir } from "./config/configDir.js";
import { hasTmux, tmuxRun } from "./tmux.js";
import { sessionSocketName } from "./tmuxRoute.js";
import { tmuxSessionEnvUpdates } from "./processEnv.js";
import { snapshotProcessTable } from "./processTable.js";
import { isTmuxServerProcess } from "./tmuxServerProcess.js";
import { CONTINUING_KILL_CAUSES, fateOfKill, findSideSessions, SIDE_OF_OPTION } from "./sideSessions.js";
import { executeRemoteCommandForTests as runCommand, primeSessionFileIndexAtBoot, resetSessionFileIndexForTests } from "./daemon.js";

const savedHome = process.env.HOME;
const savedBrowserDir = process.env.AGENT_BROWSER_SOCKET_DIR;
const home = fs.mkdtempSync(path.join(os.tmpdir(), "side-home-"));
const answers: Array<{ result?: string; error?: string }> = [];
let server: ReturnType<typeof Bun.serve>;

/** A long program whose environment names its session on every platform: macOS hides the environment of the programs it
 *  ships (sleep, sh, perl), which leaves nothing to know them by outside a tmux server that answers. */
const idleScript = path.join(home, "idle.cjs");
fs.writeFileSync(idleScript, `const [, , tag, detach] = process.argv;
if (detach) require("node:child_process").spawn(process.execPath, [__filename, tag], { detached: true, stdio: "ignore" }).unref();
else setInterval(() => {}, 1e6);
`);
const idle = (tag: string) => `${process.execPath} ${idleScript} ${tag}`;
/** Starts idle(tag) in a session of its own and exits, as setsid with `&` does; macOS has no setsid. */
const detachIdle = (tag: string) => `${idle(tag)} detach`;

beforeAll(() => {
  process.env.HOME = home;
  // A kill also runs `cast browser reap` as a child: it finds this folder, never the machine's own browsers.
  process.env.AGENT_BROWSER_SOCKET_DIR = path.join(home, "agent-browser");
  server = Bun.serve({
    port: 0, hostname: "127.0.0.1",
    fetch: async (req) => {
      const body = (await req.json().catch(() => ({}))) as { result?: string; error?: string };
      if (req.url.endsWith("/cli/command-result")) answers.push(structuredClone(body));
      return Response.json({ claimed: true });
    },
  });
});
afterAll(() => {
  process.env.HOME = savedHome;
  if (savedBrowserDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR;
  else process.env.AGENT_BROWSER_SOCKET_DIR = savedBrowserDir;
  server.stop(true);
  killIsolatedTmuxServer();
  // A test that failed midway leaves its idle programs behind.
  for (const row of snapshotProcessTable()) if (row.command.includes(`${path.basename(home)}/${path.basename(idleScript)}`)) try { process.kill(row.pid, "SIGKILL"); } catch { /* gone */ }
  fs.rmSync(home, { recursive: true, force: true });
});
beforeEach(() => { answers.length = 0; });

const tmux = (args: string[], env: Record<string, string> = {}) => {
  assertIsolatedTmux();
  const r = tmuxRun(args, { env: { ...process.env, ...env } as Record<string, string> });
  if (r.status !== 0) throw new Error(`tmux ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const up = (name: string, on: string[] = []) => tmuxRun([...on, "has-session", "-t", `=${name}`]).status === 0;
const panePid = (name: string, on: string[] = []) => Number(tmux([...on, "list-panes", "-t", `=${name}:`, "-F", "#{pane_pid}"]));
/** The daemon writes its log a moment late. */
const logged = (text: string) => pollUntil(() => fs.readFileSync(path.join(process.env.TMPDIR || "/tmp", "codecast-test-daemon.log"), "utf8").includes(text), `the log line "${text}"`);

function openPane(pane: string, session: string, conversation: string, on: string[] = []) {
  tmux([...on, "new-session", "-d", "-s", pane, "sleep 900"]);
  for (const args of tmuxSessionEnvUpdates(tmux([...on, "show-options", "-gv", "update-environment"]))) tmux([...on, ...args]);
  tmux([...on, "set-option", "-t", pane, "@codecast_session_id", session]);
  tmux([...on, "set-option", "-t", pane, "@codecast_conversation_id", conversation]);
}

let n = 0;
/** A parked session: its pane, the transcript that says it is owed work, and one side session running a long program.
 *  With `ownServer` both live on a tmux server of the session's own, as every session does on a Mac. */
async function parkedSession({ program = "sleep 901", ownServer = false } = {}) {
  const id = `${process.pid}x${++n}`;
  const conversation = `conv${id}`.padStart(32, "0");
  const session = randomUUID();
  const pane = `cc-claude-${conversation.slice(-12)}`;
  const side = `side-${id}`;
  const on = ownServer ? ["-L", sessionSocketName(pane)] : [];
  fs.writeFileSync(path.join(defaultConfigDir(), "conversations.json"), JSON.stringify({ [session]: conversation }));
  const projects = path.join(home, ".claude", "projects", "-w");
  fs.mkdirSync(projects, { recursive: true });
  fs.writeFileSync(path.join(projects, `${session}.jsonl`), JSON.stringify({
    type: "assistant", sessionId: session, timestamp: new Date().toISOString(), isApiErrorMessage: true,
    message: { role: "assistant", content: [{ type: "text", text: "You've hit your limit" }] },
  }) + "\n");
  resetSessionFileIndexForTests();
  await primeSessionFileIndexAtBoot();
  openPane(pane, session, conversation, on);
  tmux([...on, "new-session", "-d", "-s", side, program], { CLAUDE_CODE_SESSION_ID: session });
  return { conversation, session, pane, side, on, agentPid: panePid(pane, on), programPid: panePid(side, on) };
}

const config = () => ({ site_url: `http://127.0.0.1:${server.port}`, auth_token: "t" }) as Parameters<typeof runCommand>[2];
const run = async (command: string, args: object) => {
  await runCommand(`cmd-${randomUUID()}`, command, config(), JSON.stringify(args));
  await pollUntil(() => answers.length > 0, `${command}'s answer`);
  return answers.pop()!;
};
/** No profile: the switch's own teardown and nothing of any login. */
const switchAccount = async (s: { conversation: string; session: string }) => {
  const answer = await run("switch_account", { conversation_ids: [s.conversation], session_ids: { [s.conversation]: s.session }, continue_blocked: false });
  expect({ ...answer, killed: JSON.parse(answer.result ?? "{}").killed }).toMatchObject({ killed: 1 });
};

const kill = (s: { conversation: string; session: string }, cause = "killSession") =>
  run("kill_session", { conversation_id: s.conversation, session_id: s.session, cause });

describe.skipIf(!hasTmux())("a session's side sessions", () => {
  test("an account switch stops the agent and leaves its dev server running, on the same pid and port", async () => {
    const portFile = path.join(home, "port");
    const s = await parkedSession({ program: `exec '${process.execPath}' -e 'const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response(String(process.pid)) }); require("fs").writeFileSync("${portFile}", String(s.port))'` });
    await pollUntil(() => fs.existsSync(portFile) && !!fs.readFileSync(portFile, "utf8"), "the dev server's port");
    const ask = async () => Number(await (await fetch(`http://127.0.0.1:${fs.readFileSync(portFile, "utf8")}/`)).text());
    expect(await ask()).toBe(s.programPid);

    await switchAccount(s);
    expect(await stillRunning([s.agentPid])).toEqual([]);
    expect(up(s.pane)).toBe(false);
    expect(panePid(s.side)).toBe(s.programPid);
    expect(await ask()).toBe(s.programPid);
    await logged(`left running side session ${s.side} (pid ${s.programPid}): its session continues`);
  }, 60_000);

  test("the same session killed on purpose takes the program with it", async () => {
    const s = await parkedSession();
    await kill(s);
    expect(await stillRunning([s.agentPid, s.programPid])).toEqual([]);
    expect(up(s.side)).toBe(false);
    await logged(`ended side session ${s.side} (pid ${s.programPid}): its session ended`);
  }, 60_000);

  test("a Restart's kill spares it", async () => {
    const s = await parkedSession();
    await kill(s, "restart");
    expect(await stillRunning([s.agentPid, s.programPid])).toEqual([s.programPid]);
  }, 60_000);

  test("a session that came back under another id still ends what the switch spared, and nothing of anyone else's", async () => {
    const s = await parkedSession();
    const other = await parkedSession();
    fs.writeFileSync(path.join(defaultConfigDir(), "conversations.json"), JSON.stringify({ [s.session]: s.conversation }));
    await switchAccount(s);
    const resumed = randomUUID();
    openPane(s.pane, resumed, s.conversation);
    fs.writeFileSync(path.join(defaultConfigDir(), "conversations.json"), JSON.stringify({ [resumed]: s.conversation }));
    await kill({ conversation: s.conversation, session: resumed });
    expect(await stillRunning([s.programPid, other.agentPid, other.programPid])).toEqual([other.agentPid, other.programPid]);
    expect(up(s.side)).toBe(false);
  }, 60_000);

  test("a session killed before it came back ends what the switch spared", async () => {
    const s = await parkedSession();
    await switchAccount(s);
    expect(await stillRunning([s.programPid])).toEqual([s.programPid]);
    await kill(s);
    expect(await stillRunning([s.programPid])).toEqual([]);
    expect(up(s.side)).toBe(false);
  }, 60_000);

  // An agent on the Claude SDK backend or a Codex app-server thread has no pane, and a pane can be gone already.
  test("a session without a pane killed on purpose takes the program with it, named in the log", async () => {
    const s = await parkedSession();
    tmux(["kill-session", "-t", `=${s.pane}`]);
    await kill(s);
    expect(await stillRunning([s.programPid])).toEqual([]);
    expect(up(s.side)).toBe(false);
    await logged(`ended side session ${s.side} (pid ${s.programPid}): its session ended`);
  }, 60_000);

  test("a switch of a session without a pane marks and names what it spares, and a kill under another id ends it", async () => {
    const s = await parkedSession();
    const other = await parkedSession();
    tmux(["kill-session", "-t", `=${s.pane}`]);
    await run("switch_account", { conversation_ids: [s.conversation], session_ids: { [s.conversation]: s.session }, continue_blocked: false });
    expect(await stillRunning([s.programPid])).toEqual([s.programPid]);
    expect(tmux(["show-options", "-qv", "-t", s.side, SIDE_OF_OPTION])).toBe(s.conversation);
    await logged(`left running side session ${s.side} (pid ${s.programPid}): its session continues`);
    const resumed = randomUUID();
    fs.writeFileSync(path.join(defaultConfigDir(), "conversations.json"), JSON.stringify({ [resumed]: s.conversation }));
    await kill({ conversation: s.conversation, session: resumed });
    expect(await stillRunning([s.programPid, other.programPid])).toEqual([other.programPid]);
  }, 60_000);

  // tmux copies the id into a session only once the server is told to, which is after the agent's first command started it.
  test("the session an agent started the tmux server with is its own, and a later one that names nobody is not", async () => {
    assertIsolatedTmux();
    const session = randomUUID(), on = ["-L", `first-${process.pid}`];
    const env = { ...process.env } as Record<string, string>;
    const sh = (args: string[], extra = {}) => spawnSync("tmux", [...on, ...args], { env: { ...env, ...extra }, encoding: "utf8" });
    try {
      sh(["new-session", "-d", "-s", "first", "sleep 904"], { CLAUDE_CODE_SESSION_ID: session });
      sh(["new-session", "-d", "-s", "second", "sleep 904"]);
      const tmuxOf = async (args: string[]) => ({ stdout: String(spawnSync("tmux", args, { env, encoding: "utf8" }).stdout) });
      const find = (sessionId: string) => findSideSessions({ sessionId }, { tmux: tmuxOf, list: (args) => tmuxOf([...on, ...args]), hosts: async () => new Set() });
      expect((await find(session)).map((side) => side.name)).toEqual(["first"]);
      expect(await find(randomUUID())).toEqual([]);
    } finally { sh(["kill-server"]); }
  }, 60_000);

  test("on a tmux server of the session's own, a switch keeps the server for the program and a kill ends both", async () => {
    const s = await parkedSession({ ownServer: true });
    const serverPid = Number(tmux([...s.on, "display-message", "-p", "-t", `=${s.side}:`, "#{pid}"]));
    await switchAccount(s);
    expect(await stillRunning([s.agentPid])).toEqual([]);
    expect(up(s.pane, s.on)).toBe(false);
    expect(panePid(s.side, s.on)).toBe(s.programPid);
    // The session comes back in a pane elsewhere; the kill finds its program on the old server.
    const back = `cc-resume-${s.session.slice(0, 8)}`;
    openPane(back, s.session, s.conversation);
    const backPid = panePid(back);
    await kill(s);
    expect(await stillRunning([backPid, s.programPid])).toEqual([]);
    await pollUntil(async () => (await stillRunning([serverPid])).length === 0, "the emptied server's exit");
  }, 60_000);

  test("a session moved to another machine leaves its program here, named in the result, and stops its background job", async () => {
    // A program that put a helper in the background: the helper left the pane's tree and is still the program's.
    const helper = `helper.${process.pid}`, job = `job.${process.pid}`;
    const s = await parkedSession({ program: `sh -c '${detachIdle(helper)} ; exec sleep 901'` });
    const pidOf = async (tag: string) => {
      // By the end of its command: it runs under the script's real path, and macOS's temp folder is a link.
      const find = () => snapshotProcessTable().find((row) => row.command.endsWith(`${path.basename(idleScript)} ${tag}`))?.pid;
      await pollUntil(() => !!find(), tag);
      return find()!;
    };
    spawnSync("sh", ["-c", detachIdle(job)], { env: { ...process.env, CLAUDE_CODE_SESSION_ID: s.session } as Record<string, string>, stdio: "ignore" });
    const [helperPid, jobPid] = [await pidOf(helper), await pidOf(job)];

    const answer = JSON.parse((await run("release_session", { conversation_id: s.conversation, session_id: s.session })).result!);
    expect(answer.left_running).toEqual([{ tmux: s.side, pids: [s.programPid] }]);
    expect(answer.stopped.map((p: { pid: number }) => p.pid)).toEqual([jobPid]);
    expect(await stillRunning([s.agentPid, s.programPid, helperPid, jobPid])).toEqual([s.programPid, helperPid]);
    await logged(`left running side session ${s.side} (pid ${s.programPid}): its session continues on another machine`);

    // Killed later, from wherever it runs: this machine's sweep ends what it left.
    await kill(s);
    expect(await stillRunning([s.programPid])).toEqual([]);
    expect(up(s.side)).toBe(false);
    try { process.kill(helperPid, "SIGKILL"); } catch { /* ended with it */ }
  }, 60_000);

  test("a move whose tmux server does not answer reports the program as left running, never as stopped, and leaves it", async () => {
    const s = await parkedSession({ program: `exec ${idle(`program.${process.pid}`)}` });
    const serverPid = Number(tmux(["display-message", "-p", "-t", `=${s.side}:`, "#{pid}"]));
    let quiesced: { outside: Array<{ pid?: number; name: string; via: string }> };
    process.kill(serverPid, "SIGSTOP");
    try { quiesced = JSON.parse((await run("quiesce_session", { conversation_id: s.conversation, session_id: s.session, mode: "force" })).result!); }
    finally { process.kill(serverPid, "SIGCONT"); }
    expect(quiesced.outside).toContainEqual({ pid: s.programPid, name: `${path.basename(process.execPath)} (in a tmux pane)`, via: "left_running" });
    expect(quiesced.outside.filter((p) => p.via !== "left_running")).toEqual([]);
    const released = JSON.parse((await run("release_session", { conversation_id: s.conversation, session_id: s.session })).result!);
    expect(released).toMatchObject({ stopped: [], left_running: [{ tmux: s.side, pids: [s.programPid] }] });
    expect(await stillRunning([s.programPid])).toEqual([s.programPid]);
  }, 180_000);

  test("a running tmux server is told from the clients that talk to it", async () => {
    const s = await parkedSession();
    const serverPid = Number(tmux(["display-message", "-p", "-t", `=${s.side}:`, "#{pid}"]));
    const rows = new Map(snapshotProcessTable().map((row) => [row.pid, row]));
    expect(isTmuxServerProcess(rows.get(serverPid)!)).toBe(true);
    expect(isTmuxServerProcess(rows.get(s.programPid)!)).toBe(false);
    expect(isTmuxServerProcess({ pid: 7, pgid: 5, tty: "?", command: "tmux wait-for done" })).toBe(false);
    expect(isTmuxServerProcess({ pid: 7, pgid: 7, tty: "pts/3", command: "tmux attach -t x" })).toBe(false);
  });
});

describe("which kills continue the session", () => {
  test("an unnamed or unknown cause ends it", () => {
    for (const cause of [undefined, "killSession", "hide", "station_ended", "delete", "something new"]) expect(fateOfKill({ cause })).toBe("ends");
    expect(fateOfKill({ switch_agent: true })).toBe("continues");
  });

  // Every kill the server sends ahead of a resume or a start is known here by its cause: one that is not would end
  // what the session left running.
  test("every cause the server gives a kill that goes before a resume or start is listed", () => {
    const convex = path.join(import.meta.dir, "../../convex/convex");
    const files = [...new Bun.Glob("**/*.ts").scanSync(convex)].filter((f) => !/\.test\.ts$|testkit|_generated/.test(f));
    const causes = new Set<string>();
    for (const file of files) {
      const text = fs.readFileSync(path.join(convex, file), "utf8");
      for (const [call] of text.matchAll(/\b(?:enqueueKillAndResume|killUnlessQueued)\([^;]*?\);/g)) {
        const cause = /cause: "([^"]+)"/.exec(call)?.[1] ?? (call.startsWith("killUnlessQueued") ? /"([^"]+)"/.exec(call)?.[1] : undefined);
        if (cause) causes.add(cause);
      }
      const fallback = /cause: opts\.cause \?\? \(opts\.switchAgent \? "([^"]+)" : "([^"]+)"\)/.exec(text);
      if (fallback) causes.add(fallback[1]!).add(fallback[2]!);
      for (const [, cause] of text.matchAll(/command: "kill_session",\s*args: JSON\.stringify\(\{[^}]*cause: "(switch_[^"]+)"/g)) causes.add(cause!);
    }
    expect([...causes].sort()).toEqual([...CONTINUING_KILL_CAUSES].sort());
  });
});
