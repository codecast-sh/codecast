// `run_cast` runs a `cast` argv a person approved, as the default server's command. The argv
// picks the server the child talks to and the files it reads, so admission reads it as well
// as the cwd: no `--server` of another server, no `decide` behind a flag, and a path it names
// is a folder the rules must give to the sender. `cap_publish` names a file the same way
// (`<file>#<heading>`, relative to home), and `cloud_browser_sync` a conversation.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import { serversHarness, ME } from "../test-helpers/serversHarness.js";
import { admitCommands, routedEnv } from "./boot.js";
import { routedSync } from "./boot.js";
import { chooseServer } from "./choose.js";
import { router } from "./router.js";
import type { LaneCommand } from "./lanes.js";
import { readServerStore } from "./store.js";

const h = serversHarness("servers-castrun-");
const DEFAULT_CONFIG = { convex_url: "https://me.convex.cloud", auth_token: ME.token, user_id: ME.user } as Config;
const run = (id: string, argv: string[], cwd?: string): LaneCommand => ({ id, command: "run_cast", args: JSON.stringify({ decision_id: "dec-1", argv, ...(cwd ? { cwd } : {}) }) });

/** A home with a folder a rule gives to `work` and one it does not, each holding a file. */
function tree(): { home: string; b: string; open: string } {
  const b = path.join(h.home, "b", "proj");
  const open = path.join(h.home, "open");
  for (const dir of [b, open]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "NOTES.md"), "# notes\n");
  }
  h.boot(h.store({ rules: [{ path_prefix: path.join(h.home, "b"), server: "work" }] }));
  return { home: h.home, b, open };
}

const admitted = async (cmd: LaneCommand): Promise<boolean> => (await admitCommands([cmd], DEFAULT_CONFIG, (l) => h.logs.push(l))).length === 1;

describe("run_cast's argv", () => {
  test("a --server of another server is refused wherever it stands, the sender's own is not", async () => {
    const { open } = tree();
    for (const [i, argv] of [["--server", "work", "task", "ls"], ["task", "ls", "--server", "work"], ["task", "--server=work", "ls"], ["task", "ls", "--server"], ["--server", "https://work.example", "task"]].entries()) {
      expect(await admitted(run(`s${i}`, argv, open)), argv.join(" ")).toBe(false);
    }
    expect(h.logs.join("\n")).toContain("--server work is not taken");
    expect(await admitted(run("ok1", ["--server", "default", "task", "ls"], open))).toBe(true);
    expect(await admitted(run("ok2", ["task", "ls"], open))).toBe(true);
  });

  test("a leading --server does not hide the decide subcommand the daemon's own guard looks for first", async () => {
    const { open } = tree();
    expect(await admitted(run("d1", ["--server", "default", "decide", "--run"], open))).toBe(false);
    expect(await admitted(run("d2", ["--server=default", "decide"], open))).toBe(false);
    expect(await admitted(run("d3", ["decide"], open))).toBe(false);
    expect(h.logs.join("\n")).toContain("does not run cast decide");
    // A word that is only an argument of another command is not the subcommand.
    expect(await admitted(run("d4", ["task", "decide"], open))).toBe(true);
  });

  test("cast server is not run for a sender either: adding or removing a server stays at the machine", async () => {
    const { open } = tree();
    expect(await admitted(run("v1", ["server", "add", "lab", "https://lab.example"], open))).toBe(false);
    expect(await admitted(run("v2", ["--server", "default", "server", "rm", "work"], open))).toBe(false);
    expect(await admitted(run("v3", ["--server=default", "server", "ls"], open))).toBe(false);
    expect(h.logs.join("\n")).toContain("does not run cast server");
    // A word that is only an argument of another command is not the subcommand.
    expect(await admitted(run("v4", ["task", "server"], open))).toBe(true);
  });

  test("cast server mode and cast server share are refused in every argv shape, past a --server flag, its value or --", async () => {
    const { open } = tree();
    const shapes = [
      ["server", "mode", "work", "full"],
      ["--server", "work", "server", "mode", "work", "full"],
      ["--server", "default", "server", "mode", "work", "full"],
      ["--server=work", "server", "mode", "work", "full"],
      ["--server=default", "server", "mode", "work", "full"],
      ["--", "server", "mode", "work", "full"],
      ["--server", "default", "--", "server", "mode", "work", "full"],
      ["server", "share", "work", "profiles"],
      ["--server=default", "server", "share", "work", "profiles"],
      ["--server", "work", "server", "share", "work", "resources", "profiles", "models", "capabilities", "settings"],
      ["--server=work", "server", "share", "work", "none"],
      ["--server", "default", "server", "share", "work", "profiles"],
      ["--", "server", "share", "work", "profiles"],
      ["--server", "default", "--", "server", "share", "work", "none"],
      ["server", "share", "work"],
    ];
    for (const [i, argv] of shapes.entries()) expect(await admitted(run(`m${i}`, argv, open)), argv.join(" ")).toBe(false);
    // The shapes that name the sender's own server are refused for the subcommand; one that names another server, for that.
    expect(h.logs.filter((l) => l.includes("does not run cast server")).length).toBe(shapes.filter((a) => !a.some((t) => t === "--server=work" || a[a.indexOf("--server") + 1] === "work")).length);
    expect(await admitted(run("m-d", ["--server", "default", "--", "decide", "--run"], open))).toBe(false);
    // A word that is only an argument of another command is not the subcommand.
    expect(await admitted(run("m-ok", ["task", "server", "mode"], open))).toBe(true);
  });

  test("a path the argv names is a folder the rules check: absolute, with ~, relative to the cwd, or after =", async () => {
    const { b, open } = tree();
    const refused: Array<[string[], string | undefined]> = [
      [["publish", path.join(b, "NOTES.md")], open],
      [["publish", "~/b/proj/NOTES.md"], open],
      [["publish", "proj/NOTES.md"], path.join(h.home, "b")],
      [["publish", "--file=" + path.join(b, "NOTES.md")], open],
      [["publish", "../b/proj/NOTES.md"], open],
    ];
    for (const [i, [argv, cwd]] of refused.entries()) expect(await admitted(run(`p${i}`, argv, cwd)), argv.join(" ")).toBe(false);
    expect(h.logs.join("\n")).toContain("cannot run run_cast there");
    expect(await admitted(run("q1", ["publish", path.join(open, "NOTES.md")], open))).toBe(true);
    expect(await admitted(run("q2", ["publish", "NOTES.md"], open))).toBe(true);
    // A token that is no path on this machine names nothing.
    expect(await admitted(run("q3", ["publish", "~/b/proj/missing.md"], open))).toBe(true);
  });

  test("a path glued to a short flag (-C/dir) or read from a file (@file) is a folder the rules check as well", async () => {
    const { b, open } = tree();
    const refused: Array<[string[], string | undefined]> = [
      [["exec", "-C" + b, "go"], open],
      [["exec", "-C~/b/proj", "go"], open],
      [["exec", "-C../b/proj", "go"], open],
      [["flow", "edit", "ship", "@" + path.join(b, "NOTES.md")], open],
      [["flow", "edit", "ship", "@../b/proj/NOTES.md"], open],
      [["flow", "edit", "ship", "@~/b/proj/NOTES.md"], open],
    ];
    for (const [i, [argv, cwd]] of refused.entries()) expect(await admitted(run(`g${i}`, argv, cwd)), argv.join(" ")).toBe(false);
    expect(await admitted(run("g-ok1", ["exec", "-C" + open, "go"], open))).toBe(true);
    expect(await admitted(run("g-ok2", ["flow", "edit", "ship", "@NOTES.md"], open))).toBe(true);
    // A glued value that is no path on this machine names nothing.
    expect(await admitted(run("g-ok3", ["exec", "-n3", "@nothing"], open))).toBe(true);
  });

  test("the child talks to the default server whatever folder it runs in, and a single-server machine's env is untouched", () => {
    const env = { PATH: "/bin", HOME: "/home/x" };
    router.current = null;
    expect(routedEnv(env)).toBe(env);
    h.boot(h.store());
    expect(routedEnv(env)).toEqual({ ...env, CODECAST_SERVER: "default" });
    // The CLI's own choice: the env beats a folder rule's server for a cwd the rule covers.
    const store = readServerStore(h.dir, ME.url);
    const input = { argv: ["bun", "cast", "task", "ls"], env: {}, cwd: "/w/app", store, defaultUrl: ME.url, policyLocked: false, tokenOf: () => "bearer" };
    expect(chooseServer(input).kind).toBe("select");
    expect(chooseServer({ ...input, env: { CODECAST_SERVER: "default" } }).kind).toBe("none");
  });
});

const command = (id: string, name: string, args: object): LaneCommand => ({ id, command: name, args: JSON.stringify(args) });

describe("the files and conversations other commands name", () => {
  test("cap_publish's instructions file is a folder the rules check, as the handler resolves it", async () => {
    const { b, open } = tree();
    const publish = (id: string, instructions: string) => command(id, "cap_publish", { kind: "instructions", instructions, name: "x" });
    expect(await admitted(publish("i1", `${path.join(b, "NOTES.md")}#Heading`))).toBe(false);
    // Relative paths are read from home, whatever the daemon's own cwd.
    expect(await admitted(publish("i2", "b/proj/NOTES.md#Heading"))).toBe(false);
    expect(await admitted(publish("i3", "b/proj/NOTES.md"))).toBe(false);
    expect(h.logs.join("\n")).toContain("cannot run cap_publish there");
    expect(await admitted(publish("i4", `${path.join(open, "NOTES.md")}#Heading`))).toBe(true);
    expect(await admitted(publish("i5", "open/NOTES.md#Heading"))).toBe(true);
    // A skill published by name reads nothing a rule covers.
    expect(await admitted(command("i6", "cap_publish", { kind: "skill", name: "review" }))).toBe(true);
  });

  test("cloud_browser_sync for a conversation another server holds is refused", async () => {
    tree();
    routedSync()!.ledger.pin(undefined, "conv-work", "work");
    const sync = (id: string, conversation_id: string) => command(id, "cloud_browser_sync", { host_device_id: "d1", cdp_port: 9222, origin: "https://example.com", conversation_id });
    expect(await admitted(sync("b1", "conv-work"))).toBe(false);
    expect(h.logs.join("\n")).toContain("syncs to server work");
    expect(await admitted(sync("b2", "conv-mine"))).toBe(true);
  });
});
