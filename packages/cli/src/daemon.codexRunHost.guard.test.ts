import { describe, expect, test } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import { TRIGGER_DAEMON_ABILITIES } from "@codecast/shared/contracts/triggerAgent";

// A trigger's run under a Codex profile starts in the profile's own app-server through the daemon's thread start. A
// scheduler built without that host fails every such run (and the server hands such runs only to daemons that say they
// start them), and a host that reads the machine's own login would start the run on the wrong account.
describe("the daemon hosts a trigger's Codex profile run", () => {
  const src = fs.readFileSync(path.join(import.meta.dir, "daemon.ts"), "utf8");
  const sync = fs.readFileSync(path.join(import.meta.dir, "syncService.ts"), "utf8");

  test("the scheduler is built with the host", () => {
    const ctor = src.slice(src.indexOf("new TaskScheduler({"));
    expect(ctor.slice(0, ctor.indexOf("});"))).toContain("codexRunHost: () => codexRunHost(");
  });

  test("the host binds a run's conversation to its profile's server, and never reads the machine's login", () => {
    const start = src.indexOf("function codexRunHost(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("ready: readyCodexAppServer");
    // The scheduler adopts a run before the app-server is built, so the host waits for it instead of failing the run.
    expect(body).toMatch(/!codexAppServerInstance && waited < /);
    expect(body).toContain("serverOf: (id) => readyCodexAppServer(id)");
    expect(body).not.toContain("codexAppServerInstance.threadStart");
    expect(body).not.toContain("codexAccounts");
  });

  test("a parked run's thread is there when the daemon holds it live or saved for its recovery, so a resume never starts another", () => {
    const start = src.indexOf("function codexRunHost(");
    expect(src.slice(start, src.indexOf("\n}\n", start))).toContain("hasThread: (id) => appServerConversations.has(id) || persistedAppServerThreads.has(id)");
  });

  test("a failed run ends the daemon's recovery of its turn the way a remote Escape does, and waits for one already under way", () => {
    const start = src.indexOf("async function settleCodexRunRecovery(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("settlePersistedAppServerConversation(conversationId)");
    expect(body).toContain("appServerRecoveringThreads.has(threadId)");
    expect(src.slice(src.indexOf("function codexRunHost("), start)).toContain("lastTurn: codexThreadLastTurn");
    const ctor = src.slice(src.indexOf("new TaskScheduler({"));
    expect(ctor.slice(0, ctor.indexOf("});"))).toContain("settleCodexRun: settleCodexRunRecovery");
  });

  test("the host says how the recovery found a turn, and a turn that starts after it writes a record without that", () => {
    const start = src.indexOf("function codexRunHost(");
    expect(src.slice(start, src.indexOf("\n}\n", start))).toContain("recoveredEnd: (id) => persistedAppServerThreads.get(id)?.recoveredEnd ?? null");
    const started = src.slice(src.indexOf('codexAppServerInstance.on("turnStarted"'));
    const record = started.slice(started.indexOf("persistedAppServerThreads.set("), started.indexOf("persistAppServerThreadRegistrations()"));
    expect(record).toContain("activeTurnId: turnId");
    expect(record).not.toMatch(/\.\.\.previous|recoveredEnd/);
  });

  test("the thread's last turn is read from its own server, as the recovery reads it", () => {
    const start = src.indexOf("async function codexThreadLastTurn(");
    const body = src.slice(start, src.indexOf("\n}\n", start));
    expect(body).toContain("selectCodexServerFor(conversationId)");
    expect(body).toMatch(/if \(appServerConversations\.has\(conversationId\)\) return null;/); // live here: nothing to resume
    expect(src.slice(src.indexOf("function codexRunHost("), start)).toContain("shuttingDown: () => appServerShuttingDown");
    expect(body).toContain("(codexResumeParams(record, policy))");
    expect(body).toContain("if (memory.refused) return null;");
  });

  test("the poll and the claim say this daemon starts it", () => {
    expect(TRIGGER_DAEMON_ABILITIES.codex_profile_runs).toBe(true);
    expect(TRIGGER_DAEMON_ABILITIES.codex_parked_resume).toBe(true);
    expect(sync.match(/\.\.\.TRIGGER_DAEMON_ABILITIES/g)).toHaveLength(2);
  });
});
