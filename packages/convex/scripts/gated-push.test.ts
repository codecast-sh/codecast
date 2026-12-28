import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAILED_PUSH_RETRY_MS, Gate, QUIET_MS, STALE_RETRY_MS, bundledSources, shipsToProd, signatureOf, type CheckResult, type PushChanges, treeIsFreshAgainst, watcherMarkArgs } from "./gated-push";

// The pusher's contract, driven with fakes: a push happens only for a quiet,
// fresh, green tree, and a tree that moved under the push goes around again.

function harness(over: Partial<{ fresh: boolean | "unfetched"; unheld: string | null; check: CheckResult; pushCode: number; base: string; changes: PushChanges | null }> = {}) {
  let now = 1_000_000;
  let sig = "a";
  const log: string[] = [];
  const calls = { push: 0, typecheck: 0 };
  // Each push's diff and record, in order, beside the push calls above.
  const around: string[] = [];
  const recorded: Array<PushChanges | null> = [];
  const state = { fresh: true as boolean | "unfetched", unheld: null as string | null, onDiff: () => {}, check: { errors: 0, diagnostics: "" }, pushCode: 0, sigDuringPush: null as string | null, changes: { adds: ["table:voiceprints"], drops: [] } as PushChanges | null, ...over };
  const gate = new Gate({
    now: () => now,
    treeIsFresh: async () => state.fresh,
    holdProblem: async () => state.unheld,
    base: over.base,
    signature: async () => sig,
    typecheck: async () => { calls.typecheck += 1; return state.check; },
    push: async () => {
      calls.push += 1;
      around.push("push");
      if (state.sigDuringPush !== null) sig = state.sigDuringPush;
      return state.pushCode;
    },
    diff: async () => { around.push("diff"); state.onDiff(); return state.changes; },
    record: async (changes) => { around.push("record"); recorded.push(changes); },
    log: (l) => log.push(l),
  });
  return { gate, log, calls, around, recorded, state, advance: (ms: number) => { now += ms; }, setSig: (s: string) => { sig = s; } };
}

describe("gated convex push", () => {
  test("a fresh pusher pushes the tree once, the way convex dev did", async () => {
    const h = harness();
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.calls).toEqual({ push: 1, typecheck: 1 });
    expect(await h.gate.tick()).toBe("idle");
  });

  test("a save is not pushed until the tree has been quiet", async () => {
    const h = harness();
    await h.gate.tick();
    h.gate.onChange("teams.ts");
    expect(await h.gate.tick()).toBe("quiet");
    h.advance(QUIET_MS - 1);
    expect(await h.gate.tick()).toBe("quiet");
    h.gate.onChange("teams.ts"); // a second save restarts the quiet clock
    h.advance(QUIET_MS - 1);
    expect(await h.gate.tick()).toBe("quiet");
    h.advance(1);
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.calls.push).toBe(2);
  });

  test("a red typecheck never pushes, and the next save re-arms it", async () => {
    const h = harness({ check: { errors: 1, diagnostics: "teams.ts(481,54): error TS2304: Cannot find name 'feedFilter'." } });
    expect(await h.gate.tick()).toBe("errors");
    expect(h.calls.push).toBe(0);
    expect(h.log.join("\n")).toContain("feedFilter");
    // Nothing changed: no retry loop against the same red tree.
    h.advance(10 * QUIET_MS);
    expect(await h.gate.tick()).toBe("idle");
    h.state.check = { errors: 0, diagnostics: "" };
    h.gate.onChange("teams.ts");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("pushed");
  });

  test("a tree behind origin/main is refused and re-checked a minute later", async () => {
    const h = harness({ fresh: false });
    expect(await h.gate.tick()).toBe("stale");
    expect(h.calls).toEqual({ push: 0, typecheck: 0 });
    h.advance(STALE_RETRY_MS - 1);
    expect(await h.gate.tick()).toBe("quiet");
    h.state.fresh = true;
    h.advance(1);
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.log.some((l) => l.includes("BEHIND origin/main"))).toBe(true);
  });

  test("the refusal names the remote freshness is judged against, so a fork clone says upstream", async () => {
    const h = harness({ fresh: false, base: "upstream/main" });
    expect(await h.gate.tick()).toBe("stale");
    expect(h.log.some((l) => l.includes("BEHIND upstream/main") && l.includes("git pull --rebase upstream main"))).toBe(true);
  });

  test("files that moved under the push make it dirty again, even when the push succeeded", async () => {
    const h = harness();
    h.state.sigDuringPush = "b";
    expect(await h.gate.tick()).toBe("moved");
    expect(h.calls.push).toBe(1);
    h.state.sigDuringPush = null;
    expect(await h.gate.tick()).toBe("quiet");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.calls.push).toBe(2);
  });

  test("a failed push retries after a minute, or sooner on the next save", async () => {
    const h = harness({ pushCode: 1 });
    expect(await h.gate.tick()).toBe("failed");
    h.advance(FAILED_PUSH_RETRY_MS - 1);
    expect(await h.gate.tick()).toBe("quiet");
    h.state.pushCode = 0;
    h.gate.onChange("teams.ts");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("pushed");
  });

  test("codegen output, tests and dotfiles never trigger a push", () => {
    expect(shipsToProd("teams.ts")).toBe(true);
    expect(shipsToProd("lib/access.ts")).toBe(true);
    expect(shipsToProd("_generated/api.d.ts")).toBe(false);
    expect(shipsToProd("teams.roster.guard.test.ts")).toBe(false);
    expect(shipsToProd(".teams.ts.swp")).toBe(false);
    expect(shipsToProd("README.md")).toBe(false);
    const h = harness();
    h.gate.onChange("_generated/api.d.ts");
    // Still the startup push, not a second one: the change was ignored.
    expect(h.gate.tick()).resolves.toBe("pushed");
  });

  test("test fixtures never trigger a push", () => {
    expect(shipsToProd("testModules.testkit.ts")).toBe(false);
    expect(shipsToProd("lib/fakeDb.testkit.ts")).toBe(false);
    expect(shipsToProd("sessions.testing.ts")).toBe(false);
    expect(shipsToProd("packages/shared/contracts/fixtures.testkit.ts")).toBe(false);
    // A module that merely starts with "test" is a real entry module.
    expect(shipsToProd("testDb.ts")).toBe(true);
  });

  test("the shared and platform sources the backend bundles are watched and signed", async () => {
    const sources = bundledSources("/repo");
    expect(sources.map((s) => s.dir)).toEqual(["/repo/packages/convex/convex", "/repo/packages/shared", "/repo/platform/packages"]);
    expect(sources.map((s) => s.prefix)).toEqual(["", "packages/shared/", "platform/packages/"]);
    expect(shipsToProd("packages/shared/contracts/machineMessages.ts")).toBe(true);
    expect(shipsToProd("platform/packages/auth/src/index.ts")).toBe(true);
    expect(shipsToProd("packages/shared/contracts/machineMessages.test.ts")).toBe(false);
    expect(shipsToProd("packages/shared/node_modules/x/index.js")).toBe(false);
    const a = signatureOf([{ rel: "packages/shared/time/index.ts", mtimeMs: 10, size: 100 }]);
    expect(signatureOf([{ rel: "packages/shared/time/index.ts", mtimeMs: 11, size: 100 }])).not.toBe(a);
    // A save in shared dirties the gate like a save in convex/.
    const h = harness();
    await h.gate.tick();
    h.gate.onChange("packages/shared/time/index.ts");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.calls.push).toBe(2);
  });

  test("the signature moves on any shipping file's bytes and on nothing else", () => {
    const base = [
      { rel: "teams.ts", mtimeMs: 10, size: 100 },
      { rel: "_generated/api.d.ts", mtimeMs: 10, size: 5 },
    ];
    const a = signatureOf(base);
    expect(signatureOf([{ rel: "teams.ts", mtimeMs: 11, size: 100 }, base[1]!])).not.toBe(a);
    expect(signatureOf([base[0]!, { rel: "_generated/api.d.ts", mtimeMs: 99, size: 9 }])).toBe(a);
    expect(signatureOf([base[1]!, base[0]!])).toBe(a);
  });
});

describe("a fetch that fails", () => {
  test("nothing is pushed on the last known main; it says so once, tries again at the usual interval, and recovers", async () => {
    const h = harness({ fresh: "unfetched" });
    expect(await h.gate.tick()).toBe("unfetched");
    expect(h.calls).toEqual({ push: 0, typecheck: 0 });
    h.advance(STALE_RETRY_MS - 1);
    expect(await h.gate.tick()).toBe("quiet");
    h.advance(1);
    expect(await h.gate.tick()).toBe("unfetched");
    expect(h.log.filter((l) => l.includes("'git fetch' of origin/main failed"))).toHaveLength(1);
    expect(h.log.some((l) => l.includes("BEHIND"))).toBe(false);
    h.state.fresh = true;
    h.advance(STALE_RETRY_MS);
    expect(await h.gate.tick()).toBe("pushed");
    // The next spell is logged again.
    h.state.fresh = "unfetched";
    h.gate.onChange("teams.ts");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("unfetched");
    expect(h.log.filter((l) => l.includes("'git fetch' of origin/main failed"))).toHaveLength(2);
  });

  test("the real question to git: no answer while the remote is gone, though the last known main is an ancestor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gated-fetch-"));
    try {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, stdio: "pipe" });
      git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
      git(dir, "clone", "-q", "origin.git", "work");
      const work = join(dir, "work");
      git(work, "checkout", "-q", "-B", "main");
      git(work, "commit", "-q", "--allow-empty", "-m", "base");
      git(work, "push", "-q", "origin", "main");
      const fresh = treeIsFreshAgainst("origin", work);
      expect(await fresh()).toBe(true);
      renameSync(join(dir, "origin.git"), join(dir, "away.git"));
      expect(await fresh()).toBe("unfetched");
      renameSync(join(dir, "away.git"), join(dir, "origin.git"));
      expect(await fresh()).toBe(true);
      git(dir, "clone", "-q", "origin.git", "other");
      git(join(dir, "other"), "commit", "-q", "--allow-empty", "-m", "landed");
      git(join(dir, "other"), "push", "-q", "origin", "main");
      expect(await fresh()).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a tree without the hold on shared data folders", () => {
  test("is refused before the typecheck, said once, and goes out once the hold is back", async () => {
    const h = harness({ unheld: "REFUSING to push: no hold" });
    expect(await h.gate.tick()).toBe("unheld");
    h.advance(STALE_RETRY_MS);
    expect(await h.gate.tick()).toBe("unheld");
    expect(h.calls).toEqual({ push: 0, typecheck: 0 });
    expect(h.around).toEqual([]);
    expect(h.log).toEqual(["REFUSING to push: no hold"]);
    h.state.unheld = null;
    h.gate.onChange("dataSync.ts");
    h.advance(QUIET_MS);
    expect(await h.gate.tick()).toBe("pushed");
  });

  test("that lost the hold during the typecheck is refused right before the push", async () => {
    const h = harness();
    h.state.onDiff = () => { h.state.unheld = "REFUSING to push: no hold"; };
    expect(await h.gate.tick()).toBe("unheld");
    expect(h.calls).toEqual({ push: 0, typecheck: 1 });
    expect(h.around).toEqual(["diff"]);
    h.state.onDiff = () => {};
    h.state.unheld = null;
    h.advance(STALE_RETRY_MS);
    expect(await h.gate.tick()).toBe("pushed");
  });
});

describe("every push says what it changes on prod and is recorded", () => {
  test("the diff runs before the push and the push is recorded with it after", async () => {
    const h = harness();
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.around).toEqual(["diff", "push", "record"]);
    expect(h.recorded).toEqual([{ adds: ["table:voiceprints"], drops: [] }]);
  });

  test("a prod it cannot read still pushes, and records the push without changes", async () => {
    const h = harness({ changes: null });
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.recorded).toEqual([null]);
  });

  test("a failed push is not recorded; a red tree is not even diffed", async () => {
    const failed = harness({ pushCode: 1 });
    expect(await failed.gate.tick()).toBe("failed");
    expect(failed.around).toEqual(["diff", "push"]);
    const red = harness({ check: { errors: 1, diagnostics: "x" } });
    expect(await red.gate.tick()).toBe("errors");
    expect(red.around).toEqual([]);
  });

  test("a push that went out under moving files is still recorded: prod changed", async () => {
    const h = harness();
    h.state.sigDuringPush = "b";
    expect(await h.gate.tick()).toBe("moved");
    expect(h.around).toEqual(["diff", "push", "record"]);
  });

  test("drops never stop the push", async () => {
    const h = harness({ changes: { adds: [], drops: ["index:voiceprints.by_user"] } });
    expect(await h.gate.tick()).toBe("pushed");
    expect(h.calls.push).toBe(1);
  });
});

describe("the mark that records a watcher push", () => {
  test("a cast that knows --via records it as the watcher's, with what it changed", () => {
    expect(watcherMarkArgs("  --via <path>\n  --changes <file>", "abc", 3, "/t/c.json")).toEqual(
      ["cast", "ship", "mark", "--surface", "backend", "--sha", "abc", "--via", "dev watcher", "--dirty", "3", "--changes", "/t/c.json"]);
    expect(watcherMarkArgs("--changes", "abc", 0)).toEqual(["cast", "ship", "mark", "--surface", "backend", "--sha", "abc", "--via", "dev watcher"]);
  });

  test("an older cast records nothing rather than a mark that reads as a deploy", () => {
    expect(watcherMarkArgs("  --dirty <n>\n  --deploy <dp-N>", "abc", 3)).toBeNull();
    expect(watcherMarkArgs("", "abc", 0)).toBeNull();
  });
});

describe("the record runs after the tree is read again", () => {
  test("a save while the push is being recorded is not taken for a mid-push edit", async () => {
    let sig = "a";
    const gate = new Gate({
      now: () => 1_000_000, treeIsFresh: async () => true, holdProblem: async () => null, signature: async () => sig,
      typecheck: async () => ({ errors: 0, diagnostics: "" }), push: async () => 0,
      diff: async () => ({ adds: [], drops: [] }),
      record: async () => { sig = "b"; },
      log: () => {},
    });
    expect(await gate.tick()).toBe("pushed");
  });
});
