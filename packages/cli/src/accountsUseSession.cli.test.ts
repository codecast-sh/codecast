import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadScaledMs } from "./test-helpers/machineLoad.js";

const bootMs = Math.max(20_000, loadScaledMs(10_000));
const full = "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

/** `cast accounts use spare --continue …` against a server where `blocked` of the asked sessions are stopped on a limit.
 *  `answer` is what the request itself gets where that differs from its dry run. */
async function use(blocked: number, args: string[], answer: Record<string, unknown> = {}) {
  const switches: any[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const body: any = await req.json().catch(() => ({}));
      if (path === "/cli/read") return Response.json(full.startsWith(body.conversation_id) ? { conversation: { id: full }, messages: [] } : { error: "Conversation not found" });
      if (path !== "/cli/accounts/switch") return Response.json({});
      switches.push(body);
      return Response.json({ devices: blocked && !body.dry_run ? 1 : 0, conversations: blocked, unreachable: 0, ...(body.dry_run ? {} : answer) });
    },
  });
  const home = mkdtempSync(join(tmpdir(), "accounts-use-"));
  mkdirSync(join(home, ".codecast"));
  writeFileSync(join(home, ".codecast", "config.json"), JSON.stringify({ auth_token: "test-token", convex_url: `http://127.0.0.1:${server.port}` }));
  try {
    const child = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "main.ts"), "accounts", "use", "spare", ...args], {
      cwd: home, env: { PATH: process.env.PATH!, HOME: home, NODE_ENV: "test", CODECAST_NO_AUTOSTART: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: bootMs, killSignal: "SIGKILL",
    });
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, out, err, switches };
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test("a named session that is not stopped says so, switches nothing and exits 1", async () => {
  const r = await use(0, ["--continue", "--session", "jx7aaaa"]);
  expect(r.err).toContain("jx7aaaa is not stopped on a usage limit or a sign-in, so nothing was switched or restarted.");
  expect(r.out).not.toContain("✓");
  expect(r.code).toBe(1);
  expect(r.switches).toMatchObject([{ profile: "spare", conversation_ids: [full], dry_run: true }]);
}, bootMs + 5_000);

test("a stopped one is restarted alone, and without --session the switch still goes when nothing is stopped", async () => {
  const [one, all] = await Promise.all([use(1, ["--continue", "--session", "jx7aaaa"]), use(0, ["--continue"])]);
  expect(one.out).toContain("1 blocked session(s) will be restarted + continued");
  expect(one.switches.map((s) => [s.conversation_ids, !!s.dry_run])).toEqual([[[full], true], [[full], false]]);
  expect(all.out).toContain("no blocked sessions to revive");
  expect(all.code).toBe(0);
  expect(all.switches.map((s) => s.conversation_ids)).toEqual([undefined, undefined]);
}, bootMs + 5_000);

test("an id that names no session stops before any switch", async () => {
  const r = await use(1, ["--continue", "--session", "jx7none"]);
  expect(r.err).toContain("Conversation not found");
  expect(r.code).toBe(1);
  expect(r.switches).toEqual([]);
}, bootMs + 5_000);

test("an empty id stops before any request, and never becomes a switch of every stopped session", async () => {
  const runs = await Promise.all([use(2, ["--continue", "--session", ""]), use(2, ["--continue", "--session", "  "]), use(2, ["--session", ""])]);
  expect(runs[0]!.err).toContain("the session id is empty");
  expect(runs[1]!.err).toContain("the session id is empty");
  expect(runs[2]!.err).toContain("add --continue");
  for (const r of runs) {
    expect(r.code).toBe(1);
    expect(r.switches).toEqual([]);
  }
}, bootMs + 5_000);

test("one the switch could not reach stays stopped, and the answer says why and whether an account changed elsewhere", async () => {
  const named = ["--continue", "--session", "jx7aaaa"];
  const [elsewhere, nowhere, unsaved, waiting, recovered] = await Promise.all([
    use(1, named, { devices: 1, conversations: 0, unreachable: 1 }),
    use(1, named, { devices: 0, conversations: 0, unreachable: 1 }),
    use(1, named, { devices: 1, conversations: 0, unreachable: 0, unswitchable: 1, unswitchable_devices: ["Mini"] }),
    use(1, named, { devices: 1, conversations: 0, unreachable: 1, waiting_on_primary_devices: ["Cloud"] }),
    use(1, named, { devices: 0, conversations: 0, unreachable: 0 }),
  ]);
  expect(elsewhere.err).toContain("jx7aaaa stays stopped: its machine is offline. The switch to spare was sent to 1 other device(s).");
  expect(nowhere.err).toContain("jx7aaaa stays stopped: its machine is offline. Nothing was switched.");
  expect(unsaved.err).toContain("jx7aaaa stays stopped: Mini does not have spare saved.");
  expect(waiting.err).toContain("jx7aaaa stays stopped: its machine runs on the primary's login and waits for that machine.");
  expect(recovered.err).toContain("is not stopped on a usage limit or a sign-in");
  for (const r of [elsewhere, nowhere, unsaved, waiting, recovered]) {
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("✓");
  }
}, bootMs + 5_000);
