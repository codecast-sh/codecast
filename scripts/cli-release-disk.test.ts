import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diskLine, diskSaid, hostWork } from "./cli-release-disk";

/** A host run's shape around `body`, with a df whose free space is what the body last wrote to $FREE. A read that
 *  falls while the body is writing finds $FREE empty: it fails, as a df that cannot read does. */
function run(body: string, df = 'local free; free=$(cat "$FREE"); [ -n "$free" ] || return 1; echo head; echo "/dev/x 1 1 $free 1% /"') {
  const root = mkdtempSync(join(tmpdir(), "release-disk-"));
  try {
    writeFileSync(join(root, "free"), "9000");
    const script = ["set -euo pipefail", `df() { ${df}; }`, hostWork(root), body, diskSaid, 'exit "${code:-0}"'].join("\n");
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, FREE: join(root, "free"), DISK_WATCH_SECONDS: "0.1" }, timeout: 20_000 });
    return { code: r.exitCode, out: r.stdout.toString(), left: readdirSync(root) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("a release half's folder on its host, and the disk it took", () => {
  test("the line names the most the folder held and the least that was free, after both have passed", () => {
    const r = run('head -c 20000000 /dev/zero > "$TMPDIR/big"; echo 700 > "$FREE"; sleep 1; rm "$TMPDIR/big"; echo 8000 > "$FREE"; sleep 0.5');
    expect(r.code).toBe(0);
    const m = /held at most (\d+) MB; free space went from 9000 MB down to 700 MB/.exec(diskLine(`  finalize | ${r.out}`) ?? "");
    expect(Number(m?.[1])).toBeGreaterThanOrEqual(19);
  }, 30_000);

  test("the folder goes and the exit code stays, on a green run, a red one and one that stops part way", () => {
    for (const [body, code] of [["sleep 0.3", 0], ["code=3; sleep 0.3", 3], ["sleep 0.3; (exit 4)", 4]] as const) {
      const r = run(body);
      expect([r.code, r.left]).toEqual([code, ["free"]]);
    }
  }, 30_000);

  test("a disk that cannot be read says nothing and changes nothing", () => {
    const r = run("sleep 0.3", "return 1");
    expect([r.code, r.left, diskLine(r.out)]).toEqual([0, ["free"], null]);
  }, 30_000);
});
