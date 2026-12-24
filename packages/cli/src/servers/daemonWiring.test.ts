// The daemon's own call sites that feed the per-server filters. daemon.ts is
// too large to boot in a test, so these read its source the way the other
// daemon.*.test.ts guards do: each line below is where a ruled folder's work
// would reach the default server (or a lane's lease would be dropped) if it
// went back to the plain call.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const source = fs.readFileSync(path.join(import.meta.dir, "..", "daemon.ts"), "utf8");
const lineWith = (needle: string) => source.split("\n").filter((l) => l.includes(needle));

// What each line below does is tested where it lives, against the real modules
// (admit.test.ts, boot.test.ts, routing.test.ts, reload.test.ts, hold.test.ts):
// these only keep daemon.ts calling them, since it is too large to boot here.
describe("daemon call sites", () => {
  test("every delivered command, the default's too, goes through the admission check before it runs", () => {
    expect(source).toContain('const fresh = (await (await import("./servers/boot.js")).admitCommands(cmds, config, log)).filter(');
  });

  test("run_cast's own guard, which runs with no router too, finds the decide or server subcommand past flags and a --server value", () => {
    const guard = source.match(/\["decide", "server"\]\.includes\(argv\.find\([^\n]*?\) \?\? ""\)/)?.[0];
    expect(guard).toBeDefined();
    const refused = new Function("argv", `return ${guard};`) as (argv: string[]) => boolean;
    for (const argv of [["decide"], ["--server", "default", "decide"], ["--server=default", "decide", "--run"], ["--", "decide"], ["server", "rm", "work"], ["--server", "default", "server", "add"], ["--", "server"]]) expect(refused(argv), argv.join(" ")).toBe(true);
    // The verbs that change what a server may do stay at the machine, in every argv shape.
    for (const argv of [["server", "mode", "work", "full"], ["--server", "work", "server", "mode", "work", "full"], ["--server=work", "server", "mode", "work", "sync-only"], ["--", "server", "mode", "work", "full"], ["--server", "default", "--", "server", "mode", "work", "full"], ["server", "share", "work", "profiles"], ["--server", "work", "server", "share", "work", "none"], ["--server=default", "server", "share", "work", "profiles", "models"], ["--", "server", "share", "work", "none"], ["--server", "default", "--", "server", "share", "work", "resources"], ["server", "share", "work"]]) expect(refused(argv), argv.join(" ")).toBe(true);
    expect(refused(["task", "decide"])).toBe(false);
    expect(refused(["task", "server"])).toBe(false);
    expect(refused(["--server", "server", "task"])).toBe(false);
  });

  test("every site the command executor builds from a command's config is the config's own site first", () => {
    // A lane's config carries its server's site (`site_url`); `.cloud` to `.site` is only the default's fallback.
    const body = (name: string) => {
      const start = source.indexOf(name);
      const end = source.indexOf("\n}\n", start);
      return source.slice(start, end);
    };
    for (const name of ["async function executeCommandBatch(", "async function executeRemoteCommand("]) {
      const derived = body(name).split("\n").filter((l) => l.includes('.replace(".cloud", ".site")'));
      expect(derived.length, name).toBeGreaterThan(0);
      for (const line of derived) expect(line, name).toContain("config.site_url ??");
    }
  });

  test("a run_cast child is told the default server by the environment, which the CLI's own folder choice does not override", () => {
    expect(source).toContain('const env = (await import("./servers/boot.js")).routedEnv(personEnv());');
  });

  test("a started session reads its stable context with the config the command was delivered with, unless it is a lane's", () => {
    expect(source).toContain('const stableConfig = (await import("./servers/boot.js")).commandConfig(config, activeConfig);');
    expect(source).toContain("stableLaunchOptions(stableConfig, cwd, stablePrefs, conversationId)");
  });

  test("the Codex app-server declines a call its session's sync-only server cannot answer, instead of approving it", () => {
    // handlePermissionRequest answers null there (no card, no wait): a null that approved would let every tool call through unasked.
    expect(source).toContain("return decision?.approved ?? (syncService as { drivesSession?: (id: string) => boolean }).drivesSession?.(entry.conversationId) !== false;");
    expect(source).not.toMatch(/decision\?\.approved \?\? true/);
  });

  test("a log line goes out with its metadata, and a files fetch names the conversation it belongs to", () => {
    expect(source).toContain("logBelongsToDefault(message, metadata)");
    expect(fs.readFileSync(path.join(import.meta.dir, "..", "folderFetchFromPeers.ts"), "utf8")).toContain("svc.getImageUrl(storageId, conversationId)");
    expect(source).toContain("syncService.getImageUrl(storageId, conversationId)");
    expect(source).toContain("downloadImage(storageId, syncService, msg.conversation_id)");
    expect(source).toContain("syncService.getImageUrl(id, msg.conversation_id)");
    expect(source).toContain("syncService.getImageUrl(id, conversationId)");
  });

  test("a daemon that booted with one server restarts when servers.json appears", () => {
    expect(source).toContain(`conversationCache: readConversationCache, restart: () => restartDaemonProcess("servers.json appeared") });`);
  });

  test("a lease taken from a lane is recorded for that lane, and every lane's is handed back on a graceful stop", () => {
    expect(source).toContain('(await import("./servers/boot.js")).holdClaim(config, commandId, holdClaim)');
    expect(source).toContain('await releaseHeldCommandClaims(shutdownConfig) + await (await import("./servers/boot.js")).releaseHeldLaneClaims()');
  });

  test("every save of the conversation cache pins the sessions it names, which is where an agent switch and a fork write theirs", () => {
    const save = source.slice(source.indexOf("function saveConversationCache("), source.indexOf("let projectMapCache"));
    // On a line of its own after the memo assignment (the daemon's static graph is at its file ceiling, so no leaf can be imported for it), not joined onto it.
    expect(save).toContain('size: stat.size };\n    // Sessions the cache gains belong to their conversation\'s server: pinned now, nothing on a single-server machine (servers/boot.ts).\n    void import("./servers/boot.js").then((m) => m.pinCachedSessions(cache)).catch(() => {});\n');
    // The agent switch and the fork paths write their new session into the cache and save it: no path of its own to pin.
    for (const write of ["cache[newSessionId] = conversationId;", "cache[realForkId] = conversationId;", "cache[nativeId] = conversationId;"]) {
      const at = source.indexOf(write);
      expect(at, write).toBeGreaterThan(0);
      expect(source.slice(at, at + 120), write).toContain("saveConversationCache(cache);");
    }
  });

  test("herd titles are asked only about the default's sessions, and repository reads for another server's folders are not answered", () => {
    expect(source).toContain('herdTitles.refresh((await import("./servers/boot.js")).defaultIds(');
    expect(source).toContain("if (!(await mayAnswerLocalRead(request))) continue;");
  });
});

describe("command call sites", () => {
  const read = (rel: string) => fs.readFileSync(path.join(import.meta.dir, "..", rel), "utf8");

  test("cast repair and health --reconcile ask the server only about its own sessions and folders", () => {
    const index = read("index.ts");
    expect(index).toContain("fixes.filter((f) => inScope(f.sessionId, f.actualPath))");
    expect(index.match(/\(await import\("\.\/servers\/scope\.js"\)\)\.diskFilter\(\)/g)).toHaveLength(2);
  });

  test("cast cloud start refuses a conversation that syncs to another server before it opens a client", () => {
    const cloud = read("cloud/cli.ts");
    const refusal = cloud.indexOf('refusalForOtherServer({ conversationId }, "cloud hosts")');
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(cloud.indexOf("await convexClient()", refusal));
  });
});
