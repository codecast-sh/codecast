// The real entry (main.ts) in a subprocess on a scratch HOME: the server
// commands, the folder rule picking a server, `--server`, and what help and
// errors say. Nothing here signs in or reaches a server: every command run is
// one that answers from local files, or fails before it would connect.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "../proc.js";
import { personEnv } from "../sessionIdentity.js";

const entry = path.join(import.meta.dir, "..", "main.ts");
let home: string;
let work: string;

function cast(args: string[], cwd: string = home, env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env: { ...personEnv(process.env), HOME: home, CODECAST_DIR: path.join(home, ".codecast"), CODECAST_CWD: cwd, NO_COLOR: "1", ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: r.status, out: String(r.stdout), err: String(r.stderr) };
}

beforeAll(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "server-e2e-")));
  work = path.join(home, "work", "app");
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(home, ".codecast"), { recursive: true });
  fs.writeFileSync(path.join(home, ".codecast", "config.json"), JSON.stringify({ convex_url: "https://me.example" }));
});

afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

describe("one machine, one server, then two", () => {
  test("before any server is added, help has no server footer and an unknown --server is an error", () => {
    const help = cast(["feed", "--help"]);
    expect(help.code).toBe(0);
    expect(help.out).not.toContain("Server:");
    const bad = cast(["feed", "--server", "nope"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('unknown server "nope"');
  });

  test("add, rule and which work from the real entry, and the server file is private", () => {
    expect(cast(["server", "add", "work", "https://work.convex.cloud", "--web-url", "https://web.work.example"]).code).toBe(0);
    const rule = cast(["server", "rule", "add", path.join(home, "work"), "work"]);
    expect(rule.code).toBe(0);
    expect(fs.statSync(path.join(home, ".codecast", "servers.json")).mode & 0o777).toBe(0o600);
    expect(cast(["server", "which"], work).out).toContain(`-> work (https://work.convex.cloud), by the rule for ${path.join(home, "work")}`);
    expect(cast(["server", "which"], home).out).toContain("-> default (https://me.example), no rule covers it");
    const dup = cast(["server", "rule", "add", path.join(home, "work"), "default"]);
    expect(dup.code).toBe(1);
    expect(dup.err).toContain("two rules for");
  });

  test("a folder under a rule needs that server's sign-in and says how to get it, and the failure names the server", () => {
    const r = cast(["feed"], work);
    expect(r.code).toBe(1);
    expect(r.err).toContain("not signed in to server work");
    expect(r.err).toContain("cast server login work");
  });

  test("--server default runs the command against the default server whatever the folder, and help names the server", () => {
    const help = cast(["feed", "--help"], work);
    expect(help.out).toContain("Server: work (https://work.convex.cloud), chosen by the rule for");
    const other = cast(["feed", "--help"], home);
    expect(other.out).toContain("Server: default (https://me.example)");
    expect(cast(["feed", "--server", "default", "--help"], work).out).toContain("Server: default");
  });

  test("a sign-in or machine command refuses --server and says what to use", () => {
    const r = cast(["config", "--server", "work"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("always uses the default server");
  });
});

describe("a servers.json that cannot be read", () => {
  const file = () => path.join(home, ".codecast", "servers.json");
  let saved: string;
  beforeAll(() => { saved = fs.readFileSync(file(), "utf8"); });
  afterAll(() => fs.writeFileSync(file(), saved));

  test("every command that talks to a server is refused, naming the file, whatever folder it runs in", () => {
    fs.writeFileSync(file(), saved.slice(0, saved.length - 20));
    for (const cwd of [work, home]) {
      const r = cast(["feed"], cwd);
      expect(r.code).toBe(1);
      expect(r.err).toContain(file());
      expect(r.err).toContain("--server default");
    }
  });

  test("--server default still runs, and the machine's own commands are not held", () => {
    expect(cast(["feed", "--server", "default", "--help"], work).out).toContain("Server: default (https://me.example), chosen by --server default");
    expect(cast(["config", "--help"], work).code).toBe(0);
    expect(cast(["server", "which"], work).out).toContain("unknown");
  });
});

describe("a command run inside a session", () => {
  const dir = () => path.join(home, ".codecast");
  const ledger = () => path.join(dir(), "session-servers.jsonl");
  const pin = (conversation: string, server: string) => fs.appendFileSync(ledger(), `${JSON.stringify({ session: `s-${conversation}`, conversation, server })}\n`);
  let saved: string;
  beforeAll(() => { saved = fs.readFileSync(path.join(dir(), "servers.json"), "utf8"); });
  afterAll(() => { fs.writeFileSync(path.join(dir(), "servers.json"), saved); fs.rmSync(ledger(), { force: true }); });

  test("follows the server its session is pinned to, not the folder it runs in", () => {
    pin("conv-default", "default");
    pin("conv-work", "work");
    const inWork = cast(["feed", "--help"], work, { CODECAST_CONVERSATION_ID: "conv-default" });
    expect(inWork.out).toContain("Server: default (https://me.example), chosen by the session's server (default)");
    const elsewhere = cast(["feed", "--help"], home, { CODECAST_CONVERSATION_ID: "conv-work" });
    expect(elsewhere.out).toContain("Server: work (https://work.convex.cloud), chosen by the session's server (work)");
    const bySession = cast(["feed", "--help"], home, { CODECAST_SESSION_ID: "s-conv-work" });
    expect(bySession.out).toContain("chosen by the session's server (work)");
    expect(cast(["feed", "--help"], home).out).toContain("Server: default");
  });

  test("a session whose server is no longer stored is refused, naming it, not sent to the default", () => {
    pin("conv-gone", "gone");
    const r = cast(["feed"], home, { CODECAST_CONVERSATION_ID: "conv-gone" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("server gone");
    expect(r.err).toContain("never sent to another server");
  });

  test("with servers.json deleted altogether the pinned session is still refused", () => {
    pin("conv-orphan", "work");
    fs.rmSync(path.join(dir(), "servers.json"));
    const r = cast(["feed"], home, { CODECAST_CONVERSATION_ID: "conv-orphan" });
    expect(r.code).toBe(1);
    expect(r.err).toContain("server work");
  });
});

describe("the daemon's own processes", () => {
  test("an unknown CODECAST_SERVER in their environment neither picks a server nor ends them silently", () => {
    const r = cast(["_worker", "bogus"], home, { CODECAST_SERVER: "no-such-server" });
    expect(r.err).toContain("invalid worker context");
    expect(r.err).not.toContain("unknown server");
    expect(r.code).toBe(64);
  });
});
