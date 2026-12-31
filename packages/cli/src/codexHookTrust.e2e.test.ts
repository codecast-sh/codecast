// FIRST import: it moves this process onto a private tmux server.
import "./test-helpers/isolatedTmuxServer.js";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyMirrorBundle, readStamp, runHostRefresh } from "./cloud/mirror/apply.js";
import { parseMirrorBundle } from "./cloud/mirror/bundle.js";
import { buildHomeMirror } from "./cloud/mirror/push.js";
import { listCodexHooks, syncCodexHookTrust, withHookTrust } from "./codexHookTrust.js";
import { pollUntil } from "./test-helpers/pollUntil.js";
import { hasTmux, tmuxRun } from "./tmux.js";

// The installed Codex on two temp homes: the owner's machine and a host. The
// real mirror carries the owner's approval, the host's real refresh installs
// the hooks and acts on it, and the screen Codex then opens with is read. Only
// an approval that holds may skip "Hooks need review" (ct-116403).

const KEEPALIVE = `cx-hooks-keepalive-${process.pid}`;
const FEED = "stable-feed-codex.sh";

describe.skipIf(!hasTmux() || !Bun.which("codex"))("codecast's Codex hooks on a host", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-hooks-e2e-")));
  // A push over ssh carries no agent session; one here would have the refresh ask for a sign-in.
  const unset = ["CODECAST_DIR", "CODEX_HOME", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID"];
  const saved = Object.fromEntries(["HOME", ...unset].map((key) => [key, process.env[key]]));
  const argv = process.argv[1];
  const config = { user_id: "u1", stable_mode: "solo", work_enabled: true, hooks_enabled: true };
  const at = (home: string, rel: string) => path.join(home, rel);
  const toml = (home: string) => at(home, ".codex/config.toml");
  const hooksJson = (home: string) => at(home, ".codex/hooks.json");
  const editHooks = (home: string, edit: (groups: any[]) => void) => {
    const value = JSON.parse(fs.readFileSync(hooksJson(home), "utf8"));
    edit(value.hooks.SessionStart);
    fs.writeFileSync(hooksJson(home), JSON.stringify(value));
  };

  function as<T>(home: string, run: () => T): T {
    process.env.HOME = home;
    for (const key of unset) delete process.env[key];
    process.argv[1] = path.join(import.meta.dir, "index.ts");
    try { return run(); } finally {
      process.argv[1] = argv!;
      for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }

  function machine(name: string): string {
    const home = path.join(root, name);
    for (const dir of [".codex", ".codecast", "work"]) fs.mkdirSync(at(home, dir), { recursive: true });
    fs.writeFileSync(at(home, ".codecast/config.json"), JSON.stringify(config));
    fs.writeFileSync(toml(home), `model = "gpt-6-astra"\nmodel_provider = "local"\ncheck_for_update_on_startup = false\n\n[model_providers.local]\nname = "local"\nbase_url = "http://127.0.0.1:9/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n\n[projects."${home}/work"]\ntrust_level = "trusted"\n`);
    as(home, () => runHostRefresh(home));
    return home;
  }

  /** What Codex writes when the person trusts every hook on its review screen. */
  async function approve(home: string): Promise<void> {
    const rows = (await listCodexHooks(home))!;
    expect(rows.map((row) => row.trustStatus)).toEqual(["untrusted", "untrusted"]);
    fs.writeFileSync(toml(home), withHookTrust(fs.readFileSync(toml(home), "utf8"), Object.fromEntries(rows.map((row) => [row.key, row.currentHash]))));
  }

  async function push(owner: string, host: string): Promise<void> {
    const built = await buildHomeMirror({ config: config as any, home: owner, hostHome: host, deviceId: "owner", gitEnv: { GIT_CONFIG_GLOBAL: "/dev/null" } });
    const result = await applyMirrorBundle(await parseMirrorBundle(built.bytes), { home: host, configUserId: "u1", previousStamp: readStamp(host), pinnedEnvKeys: [], refresh: (home) => as(home, () => runHostRefresh(home)) });
    expect(result.errors).toEqual([]);
    expect(result.host_edited).toEqual([]);
  }

  async function opensWith(home: string): Promise<"review" | "ready"> {
    const pane = `cx-hooks-${path.basename(home)}`;
    tmuxRun(["new-session", "-d", "-s", pane, "-x", "160", "-y", "50", "-c", at(home, "work"), `env -u CODEX_HOME -u CODECAST_DIR HOME='${home}' PATH='${process.env.PATH}' codex`]);
    let screen = "";
    try {
      await pollUntil(() => {
        screen = tmuxRun(["capture-pane", "-p", "-J", "-t", pane]).stdout?.toString() ?? "";
        // Codex draws its prompt before it has read the hooks; the model under it comes after.
        return screen.includes("Hooks need review") || /GPT-6-Astra .*work/i.test(screen);
      }, "Codex's first screen", { ms: 30_000, every: 50 });
      return screen.includes("Hooks need review") ? "review" : "ready";
    } finally {
      tmuxRun(["kill-session", "-t", pane]);
    }
  }

  let owner: string;
  let unapproved: string;
  let stale: string;
  beforeAll(async () => {
    expect(tmuxRun(["new-session", "-d", "-s", KEEPALIVE]).status).toBe(0);
    [owner, unapproved, stale] = [machine("owner"), machine("unapproved"), machine("stale")];
    await approve(owner);
    await approve(stale);
    editHooks(stale, (groups) => { for (const group of groups) group.hooks[0].timeout += 1; });
  }, 90_000);

  afterAll(async () => {
    tmuxRun(["kill-session", "-t", KEEPALIVE]);
    // Codex leaves an app-server, and at times a plugin download, running for each home it opened.
    await pollUntil(() => Bun.spawnSync(["pkill", "-f", `${root}/`]).exitCode === 1, "Codex's processes stopping", { ms: 10_000, every: 100 });
    fs.rmSync(root, { recursive: true, force: true });
  });

  test.concurrent("approved on the owner's machine: the screen is skipped, also after the next push, until the approval is withdrawn", async () => {
    const host = machine("host-approved");
    await push(owner, host);
    expect(await opensWith(host)).toBe("ready");
    await push(owner, host);
    expect((await listCodexHooks(host))!.map((row) => row.trustStatus)).toEqual(["trusted", "trusted"]);
    expect(fs.readFileSync(toml(host), "utf8")).not.toContain(`${owner}/.codex/hooks.json`);
    await push(unapproved, host); // the same device, its approval gone
    expect(await opensWith(host)).toBe("review");
  }, 90_000);

  test.concurrent("not approved: the screen stays", async () => {
    const host = machine("host-unapproved");
    await push(unapproved, host);
    expect(await opensWith(host)).toBe("review");
  }, 60_000);

  test.concurrent("a stale approval: the screen stays", async () => {
    expect((await listCodexHooks(stale))!.map((row) => row.trustStatus)).toEqual(["modified", "modified"]);
    const host = machine("host-stale");
    await push(stale, host);
    expect(await opensWith(host)).toBe("review");
  }, 60_000);

  test.concurrent("an edited command on the host: the screen stays", async () => {
    const host = machine("host-command");
    await push(owner, host);
    editHooks(host, (groups) => { groups[0].hooks[0].command += " --more"; });
    await syncCodexHookTrust(host);
    expect(fs.readFileSync(toml(host), "utf8").match(/trusted_hash/g)).toHaveLength(1);
    expect(await opensWith(host)).toBe("review");
  }, 60_000);

  test.concurrent("an edited script on the host: the screen comes back", async () => {
    const host = machine("host-script");
    await push(owner, host);
    fs.appendFileSync(at(host, `.codecast/hooks/${FEED}`), "echo edited\n");
    await syncCodexHookTrust(host);
    expect(await opensWith(host)).toBe("review");
  }, 60_000);

  test.concurrent("someone else's hook beside ours: the screen stays for theirs", async () => {
    const host = machine("host-theirs");
    await push(owner, host);
    // Ahead of ours, so it takes over the key one of ours was trusted under.
    editHooks(host, (groups) => { groups.unshift({ hooks: [{ type: "command", command: "/opt/theirs.sh", timeout: 5 }] }); });
    await syncCodexHookTrust(host);
    expect((await listCodexHooks(host))!.map((row) => [path.basename(row.command!), row.trustStatus])).toEqual([["theirs.sh", "untrusted"], [FEED, "trusted"], ["task-context-codex.sh", "trusted"]]);
    expect(await opensWith(host)).toBe("review");
  }, 60_000);
});
