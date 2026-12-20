// `run_cast` runs a `cast` argv a person approved, as the default server's command. The argv
// picks the server the child talks to and the files it reads, so admission reads it as well
// as the cwd: no `--server` of another server, no `decide` behind a flag, and a path it names
// is a folder the rules must give to the sender.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Config } from "../config/types.js";
import { serversHarness, ME } from "../test-helpers/serversHarness.js";
import { admitCommands, routedEnv } from "./boot.js";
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
