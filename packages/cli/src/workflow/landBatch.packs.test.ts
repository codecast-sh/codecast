// The one index landings keep over a checkout's git packs (landBatch.ts indexPacks).
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "../lineMerge";
import { indexPacks } from "./landBatch";

test("many packs get one index, none is removed, and it is not written again until more come", () => {
  const at = mkdtempSync(join(tmpdir(), "land-packs-"));
  const exec: Exec = (cmd, args, cwd) => {
    const r = spawnSync(cmd, args, { cwd, encoding: "utf-8" });
    return { status: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  };
  const git = (...a: string[]) => { const r = exec("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], at); expect(r.status, r.stderr).toBe(0); return r.stdout; };
  const pack = (name: string) => { writeFileSync(join(at, name), name); git("add", "."); git("commit", "-qm", name); git("repack", "-dq"); };
  const dir = join(at, ".git/objects/pack"), index = join(dir, "multi-pack-index");
  const packs = () => readdirSync(dir).filter((f) => f.endsWith(".pack")).sort();
  const said: string[] = [];
  const run = (least?: number) => indexPacks(exec, at, (l) => said.push(l), least);
  try {
    git("init", "-q");
    pack("a"); pack("b"); pack("c");
    const before = packs();
    // Three at least: how many a repack leaves is the git version's.
    expect(before.length).toBeGreaterThanOrEqual(3);
    run();
    expect(existsSync(index)).toBe(false);
    run(3);
    expect(existsSync(index)).toBe(true);
    expect(packs()).toEqual(before);
    git("fsck", "--strict");
    run(1);
    expect(said).toEqual([`indexed ${before.length} git packs together`]);
  } finally { rmSync(at, { recursive: true, force: true }); }
});
