// `cast claude` run for real against a stand-in claude and a stand-in server, in a home of its own. Two other sessions of
// the machine write their transcripts the whole time, as they do on a busy one.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawn } from "child_process";

setDefaultTimeout(40_000);

const A = "aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa";
const B = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const cleanups: Array<() => void> = [];
afterEach(() => { for (const f of cleanups.splice(0).reverse()) f(); });

/** The managedSessions calls the wrapper makes, as the server answered them before it refused a foreign id (ct-120185). */
function standInServer() {
  const conversations: Record<string, { session_id: string }> = { convA: { session_id: A }, convB: { session_id: B } };
  const managed = new Map<string, { conversation_id?: string }>();
  const calls: Array<{ name: string; args: any }> = [];
  const holderOf = (id: string) => Object.keys(conversations).find((c) => conversations[c].session_id === id);
  const answer = (name: string, a: any): unknown => {
    calls.push({ name, args: a });
    if (name === "registerManagedSession") managed.set(a.session_id, managed.get(a.session_id) ?? {});
    if (name === "unregisterManagedSession") managed.delete(a.session_id);
    if (name === "getPendingMessagesForSession") return [];
    if (name === "getConversationBySessionId") {
      const id = holderOf(a.claude_session_id) ?? managed.get(a.claude_session_id)?.conversation_id;
      return id ? { conversation_id: id, session_id: conversations[id].session_id } : null;
    }
    if (name === "updateManagedSessionId") {
      const row = managed.get(a.old_session_id);
      if (!row) return { found: false };
      if (managed.has(a.new_session_id) || holderOf(a.new_session_id)) throw new Error("Session ID already registered");
      managed.delete(a.old_session_id);
      managed.set(a.new_session_id, row);
    }
    if (name === "updateSessionConversation") {
      const row = managed.get(a.session_id);
      if (!row) throw new Error("Managed session not found");
      row.conversation_id = a.conversation_id;
      conversations[a.conversation_id].session_id = a.session_id;
    }
    return null;
  };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const body = (await req.json()) as any;
      try {
        return Response.json({ status: "success", value: answer(String(body.path).split(":")[1], body.args[0] ?? body.args), logLines: [] });
      } catch (err) {
        return Response.json({ status: "error", errorMessage: String(err), logLines: [] });
      }
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}`, conversations, calls, managed };
}

/** Runs the wrapper with `args` for `seconds`. The stand-in claude records what it was started with and writes the
 *  transcripts of A and B, and of the id it was given. */
async function runWrapper(server: ReturnType<typeof standInServer>, args: string[], seconds: number, during: (id: string | undefined) => void = () => {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cast-claude-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const project = path.join(home, ".claude", "projects", "-repo");
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(home, ".codecast"));
  fs.mkdirSync(path.join(home, "bin"));
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "stand-in", convex_url: server.url }));
  fs.writeFileSync(path.join(home, "bin", "claude"), `#!/bin/bash
printf '%s\\n' "$@" > "$HOME/started.tmp"; echo "\${CODECAST_SESSION_ID:-}" > "$HOME/env"; mv "$HOME/started.tmp" "$HOME/started"
own=""; while [ $# -gt 0 ]; do case "$1" in --session-id|--resume|-r) own="$2";; esac; shift; done
for i in $(seq ${seconds * 4}); do
  echo '{}' >> "${project}/${A}.jsonl"; echo '{}' >> "${project}/${B}.jsonl"
  [ -n "$own" ] && echo '{}' >> "${project}/$own.jsonl"
  sleep 0.25
done
`, { mode: 0o755 });
  const runner = path.join(home, "run.ts");
  fs.writeFileSync(runner, `import { runClaudeWrapper } from ${JSON.stringify(path.join(import.meta.dir, "claudeWrapper.ts"))};\nawait runClaudeWrapper(process.argv.slice(2));\n`);
  const child = spawn(process.execPath, [runner, ...args], {
    cwd: home,
    stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, PATH: `${path.join(home, "bin")}:${process.env.PATH}`, TMPDIR: home, CODECAST_NO_AUTO_UPDATE: "1", CODECAST_SESSION_ID: A },
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });
  const done = new Promise<number | null>((r) => child.on("exit", r));
  cleanups.push(() => child.kill("SIGKILL"));
  const started = path.join(home, "started");
  while (!fs.existsSync(started) && child.exitCode === null) await Bun.sleep(50);
  const given = fs.readFileSync(started, "utf-8").split("\n").slice(0, -1);
  const at = given.indexOf("--session-id");
  during(at === -1 ? undefined : given[at + 1]);
  expect({ code: await done, output }).toEqual({ code: 0, output: "" });
  return { given, env: fs.readFileSync(path.join(home, "env"), "utf-8").trim() };
}

const named = (calls: Array<{ name: string; args: any }>) =>
  new Set(calls.flatMap((c) => [c.args.session_id, c.args.new_session_id, c.args.old_session_id, c.args.claude_session_id].filter(Boolean)));

test("a fresh session gets its own id, and two sessions writing beside it keep theirs", async () => {
  const server = standInServer();
  const { given, env } = await runWrapper(server, ["--model", "opus"], 8, (id) => {
    // The daemon makes the conversation once the session's first message is there.
    if (id) server.conversations.own = { session_id: id };
  });
  expect(server.conversations.convA.session_id).toBe(A);
  expect(server.conversations.convB.session_id).toBe(B);
  const id = given[given.indexOf("--session-id") + 1];
  expect(id).toMatch(UUID);
  expect(given.filter((a) => a !== "--session-id" && a !== id)).toEqual(["--model", "opus"]);
  expect(env).toBe(id);
  expect([...named(server.calls)]).toEqual([id]);
  expect(server.calls.filter((c) => c.name === "updateSessionConversation").map((c) => c.args.conversation_id)).toEqual(["own"]);
  expect(server.managed.size).toBe(0);
});

test("a resumed session keeps its id and is linked to its own conversation only", async () => {
  const server = standInServer();
  const own = "cccccccc-3333-4333-8333-cccccccccccc";
  server.conversations.own = { session_id: own };
  const { given } = await runWrapper(server, ["-r", own], 5);
  expect(given).toEqual(["-r", own]);
  expect([...named(server.calls)]).toEqual([own]);
  expect(server.conversations).toEqual({ convA: { session_id: A }, convB: { session_id: B }, own: { session_id: own } });
});

test("a session claude picks itself is started as asked and nothing is registered or linked", async () => {
  const server = standInServer();
  const { given, env } = await runWrapper(server, ["--continue"], 4);
  expect(given).toEqual(["--continue"]);
  expect(env).toBe("");
  expect(server.calls).toEqual([]);
  expect(server.conversations).toEqual({ convA: { session_id: A }, convB: { session_id: B } });
});
