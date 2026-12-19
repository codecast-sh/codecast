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

describe("daemon call sites", () => {
  test("a started session reads its stable context with the config of the command that started it, so a lane's session asks its own server", () => {
    for (const call of ["stableLaunchOptions(", "prepareLaunchStableContext(", "refreshStableCache("]) {
      const used = lineWith(call).filter((l) => !/function |import /.test(l) && /\bconfig\b/.test(l) && l.includes("stableOpts"));
      expect(used.length).toBeGreaterThan(0);
      for (const l of used) expect(l).not.toContain("activeConfig");
    }
    expect(source).toContain("const stableOpts = stableLaunchOptions(config, cwd, stablePrefs, conversationId);");
  });

  test("a lease taken from a lane is recorded for that lane, and every lane's is handed back on a graceful stop", () => {
    expect(source).toContain('(await import("./servers/boot.js")).holdClaim(config, commandId, holdClaim)');
    expect(source).toContain('await releaseHeldCommandClaims(shutdownConfig) + await (await import("./servers/boot.js")).releaseHeldLaneClaims()');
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
    expect(index).toContain("fixes.filter((f) => scope.session(f.sessionId) && scope.folder(f.actualPath))");
    expect(index).toContain("scope.session(id) && scope.folder(cwd ?? undefined)");
  });

  test("cast cloud start refuses a conversation that syncs to another server before it opens a client", () => {
    const cloud = read("cloud/cli.ts");
    const refusal = cloud.indexOf('refusalForOtherServer({ conversationId }, "cloud hosts")');
    expect(refusal).toBeGreaterThan(0);
    expect(refusal).toBeLessThan(cloud.indexOf("await convexClient()", refusal));
  });
});
