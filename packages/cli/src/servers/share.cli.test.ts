// What `cast server share` and `ls` show a person of the profile ids a server is sent, and who may run share and
// mode: not an agent a server started. The allowlists the ids pass are in share.test.ts.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pointCodecastDir } from "../test-helpers/codecastDir.js";
import { runAdd, runLogin, runLs, runMode, runRm, runRuleAdd, runRuleRm, runShare, sharedProfileIds, showSentProfiles, type ServersCliDeps } from "./command.js";
import { LEDGER_FILE, ServerLedger } from "./ledger.js";
import { readServerStore, serversPath } from "./store.js";

let dir: string;
let out: string[];
let prevDir: string | undefined;

const deps = (): ServersCliDeps => ({
  configDir: () => dir,
  defaultServer: () => ({ url: "https://me.example", locked: false }),
  cwd: () => "/home/me",
  log: (l) => out.push(l),
  readStdin: () => "",
  login: () => ({ fetch: async () => ({ ok: true, status: 200, statusText: "x", json: async () => ({ auth_token: "bearer-work", user_id: "u-work" }) }), deviceId: () => "dev-1", browser: async () => ({ apiToken: "b", userId: "u" }) }),
});

beforeEach(() => {
  prevDir = process.env.CODECAST_DIR;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "server-share-cli-"));
  pointCodecastDir(dir);
  out = [];
});

afterEach(() => {
  if (prevDir === undefined) delete process.env.CODECAST_DIR; else process.env.CODECAST_DIR = prevDir;
  fs.rmSync(dir, { recursive: true, force: true });
});

const read = () => readServerStore(dir, "https://me.example");

describe("the ids a server is sent, and who may change what it is shared", () => {
  const seeded = { claude: { collected_at: 1, profiles: [{ id: "claude-go", models: [] }] }, codex: { collected_at: 1, autoNamed: ["bob"], profiles: [{ id: "alice", models: [] }, { id: "bob", models: [] }] }, opencode: { collected_at: 1, profiles: [] } };
  const withIds = (extra: Partial<ServersCliDeps> = {}): ServersCliDeps => ({ ...deps(), profiles: async () => seeded, ...extra });
  const add = async () => {
    runAdd("work", "https://work.convex.cloud", {}, deps());
    runAdd("lab", "https://lab.convex.cloud", {}, deps());
    await runLogin("work", "setup-1", deps());
    out = [];
  };

  test("sharing profiles prints the exact ids each agent sends, what an id is, and that cast cannot rename one", async () => {
    await add();
    runShare("work", ["profiles", "models"], withIds());
    await showSentProfiles("work", withIds());
    const text = out.join("\n");
    expect(text).toContain("Profile ids sent to work");
    expect(out).toContain("  claude profiles: claude-go");
    expect(out).toContain("  codex profiles: alice (withheld: bob, named after the account's email, rename it to share it)");
    expect(out).toContain("  opencode profiles: none");
    expect(text).toContain("codex login named for its email is withheld");
    expect(text).toContain("cast has no command that renames a saved account");
    expect(text).toContain("cast server share work <the other categories>");
    // Not shared, nothing to show: no inventory is read for it.
    out = [];
    runShare("work", ["models"], deps());
    await showSentProfiles("work", withIds({ profiles: async () => { throw new Error("read"); } }));
    expect(out.filter((l) => l.includes("Profile ids"))).toEqual([]);
  });

  test("a withheld profile comes with the two steps that rename it, on the paths this machine keeps it at", async () => {
    await add();
    runShare("work", ["profiles"], withIds());
    await showSentProfiles("work", withIds());
    const text = out.join("\n");
    expect(text).toContain(`1. Move the profile directory: mv ${path.join(dir, "codex-accounts", "bob")} ${path.join(dir, "codex-accounts", "<new-name>")}`);
    expect(text).toContain(`2. In ${path.join(dir, "codex-accounts.json")}, under "profiles", change the key "bob" to "<new-name>".`);
    expect(text).toContain("A new name is up to 41 letters, digits, dots, underscores or dashes, starting with a letter or digit, and is not the email's local part, its domain's first label or that label with a -N suffix.");
    // Nothing withheld, nothing to rename.
    out = [];
    await showSentProfiles("work", withIds({ profiles: async () => ({ ...seeded, codex: { collected_at: 1, profiles: [{ id: "alice", models: [] }] } }) }));
    expect(out.join("\n")).not.toContain("Move the profile directory");
  });

  test("ls lists the ids a server that shares profiles is sent, as text and in --json, and says nothing for one that does not", async () => {
    await add();
    runShare("work", ["profiles"], deps());
    const shown = await sharedProfileIds(withIds());
    expect(shown?.codex).toEqual({ ids: ["alice"], withheld: 1, withheldIds: ["bob"] });
    out = [];
    runLs({}, deps(), shown);
    expect(out).toContain("  work sends codex profiles: alice (withheld: bob, named after the account's email, rename it to share it)");
    expect(out.filter((l) => l.startsWith("  lab sends"))).toEqual([]);
    out = [];
    runLs({ json: true }, deps(), shown);
    const rows = JSON.parse(out[0]).servers;
    expect(rows.find((r: { name: string }) => r.name === "work").profile_ids.codex.ids).toEqual(["alice"]);
    expect(rows.find((r: { name: string }) => r.name === "lab").profile_ids).toBeUndefined();
    runShare("work", ["models"], deps());
    expect(await sharedProfileIds(withIds())).toBeUndefined();
    // A machine that cannot read its profiles shows none, and still lists.
    runShare("work", ["profiles"], deps());
    expect((await sharedProfileIds(withIds({ profiles: async () => { throw new Error("read"); } })))?.codex.ids).toEqual([]);
  });

  test("share and mode are refused inside a session of an extra server, or with an extra server named, and nothing is written", async () => {
    await add();
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-w", "conv-w", "work");
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-d", "conv-d", "default");
    const before = fs.readFileSync(serversPath(dir), "utf-8");
    for (const env of [{ CODECAST_CONVERSATION_ID: "conv-w" }, { CODECAST_SESSION_ID: "sess-w" }, { CODECAST_MANAGED_SESSION: "sess-w" }, { CODECAST_SERVER: "lab" }]) {
      expect(() => runShare("work", ["profiles", "models", "capabilities"], { ...deps(), env: () => env }), JSON.stringify(env)).toThrow(/refused inside a session of server/);
      expect(() => runMode("work", "full", { ...deps(), env: () => env }), JSON.stringify(env)).toThrow(/refused inside a session of server/);
    }
    expect(fs.readFileSync(serversPath(dir), "utf-8")).toBe(before);
    // A session of the default server, no session, and the default named: a person's own terminal.
    for (const env of [{ CODECAST_CONVERSATION_ID: "conv-d" }, {}, { CODECAST_SERVER: "default" }, { CODECAST_CONVERSATION_ID: "conv-unknown" }]) {
      runShare("work", ["models"], { ...deps(), env: () => env });
      runMode("work", "sync-only", { ...deps(), env: () => env });
    }
    expect(read().servers.work).toMatchObject({ share: ["models"], mode: "sync-only" });
  });

  test("every command that writes servers.json is refused inside a session of an extra server, and nothing is written", async () => {
    await add();
    runRuleAdd("/w", "work", deps());
    new ServerLedger(path.join(dir, LEDGER_FILE)).pin("sess-w", "conv-w", "work");
    const before = fs.readFileSync(serversPath(dir), "utf-8");
    const writers: Array<[string, (d: ServersCliDeps) => unknown]> = [
      ["add", (d) => runAdd("extra", "https://extra.convex.cloud", {}, d)],
      ["rm", (d) => runRm("lab", {}, d)],
      ["rm --force", (d) => runRm("work", { force: true }, d)],
      ["login", (d) => runLogin("work", "setup-2", d)],
      ["rule add", (d) => runRuleAdd("/elsewhere", "work", d)],
      ["rule rm", (d) => runRuleRm("/w", d)],
      ["share", (d) => runShare("work", ["profiles"], d)],
      ["mode", (d) => runMode("work", "sync-only", d)],
    ];
    for (const env of [{ CODECAST_CONVERSATION_ID: "conv-w" }, { CODECAST_SERVER: "lab" }]) {
      for (const [verb, run] of writers) {
        const refused = await Promise.resolve().then(() => run({ ...deps(), env: () => env })).then(() => undefined, (e: Error) => e);
        expect(refused?.message, `${verb} ${JSON.stringify(env)}`).toMatch(/refused inside a session of server/);
      }
    }
    expect(fs.readFileSync(serversPath(dir), "utf-8")).toBe(before);
    // The same commands, from a person's own terminal, write.
    runRuleAdd("/elsewhere", "work", { ...deps(), env: () => ({}) });
    expect(read().rules.map((r) => r.path_prefix)).toContain("/elsewhere");
  });
});
