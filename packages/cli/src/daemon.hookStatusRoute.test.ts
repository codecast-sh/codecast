// /hook/status is an unauthenticated loopback route, and both of its status
// paths build a file name out of the session id the caller sent: the gate's
// deferred write during boot, and persistHookStatus once the handler is up.
// Without a check on the id, `session_id=../config` writes over
// ~/.codecast/config.json. The route rejects a bad id before either path runs.

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isSafeStatusSessionId, normalizeHookStatus, syncHookTranscript } from "./daemon.js";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "daemon.ts"), "utf8");

describe("hook status session ids", () => {
  test("accepts the ids real callers send", () => {
    for (const id of [
      "9f8c1e2a-4b6d-4f31-9c0a-1b2c3d4e5f60",
      "session_123",
      "a",
      "cast-term-1.2",
      "A".repeat(128),
    ]) {
      expect(isSafeStatusSessionId(id), id).toBe(true);
    }
  });

  test("rejects anything that could name a file outside the status directory", () => {
    for (const id of [
      "../config",
      "..",
      ".",
      "../../.ssh/id_rsa",
      "a/b",
      "a\\b",
      ".hidden",
      "",
      "a b",
      "a\tb",
      "a\nb",
      "a\u0000b",
      "A".repeat(129),
    ]) {
      expect(isSafeStatusSessionId(id), JSON.stringify(id)).toBe(false);
    }
  });

  // The predicate only helps where it is called. Both writes are downstream of
  // this one branch, so the guard is that the branch still runs the check.
  test("the route checks the id before it delivers a status", () => {
    const routeAt = src.indexOf('req.url?.startsWith("/hook/status")');
    expect(routeAt).toBeGreaterThan(-1);
    const checkAt = src.indexOf("isSafeStatusSessionId(sessionId)", routeAt);
    const deliverAt = src.indexOf("hookStatusGate.deliver(sessionId", routeAt);
    expect(checkAt).toBeGreaterThan(routeAt);
    expect(deliverAt).toBeGreaterThan(checkAt);
  });

  // The gate's deferred write and the handler's persisted write are both live
  // during the boot window, for the same session and the same path. One
  // ordered writer is what keeps a Stop from landing before the PostToolUse
  // that preceded it, and keeps two writes off one file.
  test("one ordered writer owns the agent status directory", () => {
    const writes = src.match(/writeFile\(path\.join\(AGENT_STATUS_DIR/g) ?? [];
    expect(writes.length, "every agent status write goes through queueAgentStatusWrite").toBe(1);
    const chainAt = src.indexOf("agentStatusWriteChain = agentStatusWriteChain");
    expect(chainAt).toBeGreaterThan(-1);
    expect(src.indexOf("writeFile(path.join(AGENT_STATUS_DIR")).toBeGreaterThan(chainAt);
  });
});

// The hook builds one dict of extras, urlencodes it for the push and writes the
// same dict to the fallback file, so both transports deliver strings. Every
// reader coerces through this one function (ct-49533).
describe("hook status wire coercion", () => {
  const base = { status: "idle" as const, ts: 1_800_000_000 };

  test("the hook's string extras become the typed record", () => {
    expect(normalizeHookStatus({ ...base, session_boundary: "1", turn_completed_at: "1800000000" }))
      .toEqual({ ...base, session_boundary: true, turn_completed_at: 1_800_000_000 });
  });

  test("a record with no extras claims neither", () => {
    expect(normalizeHookStatus(base)).toEqual({ ...base, session_boundary: undefined, turn_completed_at: undefined });
  });

  // persistHookStatus writes the coerced record back to the file the watcher
  // and the boot replay read, so a second pass must not double-convert.
  test("coercion is idempotent over its own output", () => {
    const once = normalizeHookStatus({ ...base, session_boundary: "1", turn_completed_at: "1800000000" });
    expect(normalizeHookStatus(once)).toEqual(once);
  });

  test("the fallback file's dialog string becomes a flag", () => {
    expect(normalizeHookStatus({ ...base, status: "permission_blocked", dialog: "1" }).dialog).toBe(true);
    expect(normalizeHookStatus({ ...base, dialog: "0" }).dialog).toBeUndefined();
  });

  test("junk claims nothing rather than a boundary at time zero", () => {
    const out = normalizeHookStatus({ ...base, session_boundary: "0", turn_completed_at: "not-a-number" });
    expect(out.session_boundary).toBeUndefined();
    expect(out.turn_completed_at).toBeUndefined();
  });
});

// LOCAL-02, second half. handleStatusData applied the launch fence and
// returned, but the sink around it went on to persist the record and schedule
// a transcript ingestion anyway — so a REJECTED hook post still did work. The
// route itself is exercised in daemon.hookIngress.test.ts; these guard the
// shape of the sink, which closes over a thousand lines of daemon state and
// cannot be lifted out of it.
describe("the hook status sink", () => {
  const sink = src.slice(src.indexOf("setHookStatusSink((sessionId, data) => {"));
  const body = sink.slice(0, sink.indexOf("\n  });"));

  test("admission comes first, and a rejection returns before any effect", () => {
    const admitAt = body.indexOf("admitHookPost(sessionId, data)");
    expect(admitAt).toBeGreaterThan(-1);
    expect(body.slice(admitAt, admitAt + 60)).toContain("return");
    for (const effect of ["persistHookStatus(sessionId, data)", "handleStatusData(sessionId, data)", "syncHookTranscript("]) {
      expect(body.indexOf(effect), effect).toBeGreaterThan(admitAt);
    }
  });

  test("the transcript is resolved from the session, not taken from the post", () => {
    expect(body).toContain("hookTranscriptFor(sessionId, data)");
    expect(body).not.toContain("data.transcript_path ||");
  });
});

// A hook post names a transcript, and that path decides which file is read and
// attributed to the session. Only this session's own transcript is believed.
describe("hook transcript resolution", () => {
  const fn = src.slice(src.indexOf("function hookTranscriptFor("));

  test("it asks whether the path is this session's transcript (claudeConfigDirs.transcript.test.ts)", () => {
    const guard = fn.slice(0, fn.indexOf("return claudeTranscriptFor"));
    expect(guard).toContain("if (isClaudeTranscriptOf(supplied, sessionId)) return supplied;");
  });

  test("an unmatched path falls back to the session file index rather than being used", () => {
    const returns = fn.slice(0, fn.indexOf("\n  }\n")).match(/return [^;]+;/g) ?? [];
    expect(returns).toEqual(["return supplied;", "return claudeTranscriptFor(sessionId);"]);
  });
});

// A transcript the daemon already follows keeps its retry owner in the map, so
// a hook that asked only the map went on uploading a session after the person
// had switched to "only the folders I choose".
describe("a hook's re-read of a transcript already followed", () => {
  const reads = (scope: { sync_mode: "all" | "selected"; sync_projects?: string[]; sync_excluded?: string[] }) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hook-scope-"));
    const file = path.join(dir, "-work-app", "5d0c9a52-0000-4000-8000-000000000001.jsonl");
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, JSON.stringify({ type: "user", cwd: "/work/app" }) + "\n");
    let count = 0;
    const syncs = new Map([[file, { invalidate: () => { count++; } }]]);
    syncHookTranscript(syncs as never, file, path.basename(file, ".jsonl"), { config: scope } as never);
    fs.rmSync(dir, { recursive: true, force: true });
    return count;
  };

  test("reads it while its folder syncs", () => {
    expect(reads({ sync_mode: "all" })).toBe(1);
    expect(reads({ sync_mode: "selected", sync_projects: ["/work/app"] })).toBe(1);
  });

  test("leaves it alone once its folder no longer does", () => {
    expect(reads({ sync_mode: "selected", sync_projects: [] })).toBe(0);
    expect(reads({ sync_mode: "all", sync_excluded: ["/work/app"] })).toBe(0);
  });
});
