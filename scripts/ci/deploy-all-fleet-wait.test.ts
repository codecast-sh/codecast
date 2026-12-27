import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Runs await_fleet as deploy-all.sh defines it, with a fake run.sh, `cast` and `sleep`: nothing real is asked.
const REPO = join(import.meta.dir, "..", "..");
const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

function wait(o: { run: string; cast: string }) {
  const dir = mkdtempSync(join(tmpdir(), "fleet-wait-"));
  made.push(dir);
  const put = (rel: string, body: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), `#!/bin/bash\n${body}\n`);
    chmodSync(join(dir, rel), 0o755);
  };
  put("packages/convex/run.sh", o.run);
  put("bin/cast", o.cast);
  put("bin/sleep", "echo slept >&2");
  mkdirSync(join(dir, "scripts"));
  cpSync(join(REPO, "scripts/convex-prod-env.sh"), join(dir, "scripts/convex-prod-env.sh"));
  const fn = readFileSync(join(REPO, "scripts/deploy-all.sh"), "utf-8").match(/^await_fleet\(\) \{\n[\s\S]*?^\}$/m)![0];
  const r = spawnSync("bash", ["-c", `set -e\n${fn}\nif await_fleet 1.2.3 3; then echo ready; else echo behind; fi`], {
    cwd: dir, env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: dir }, encoding: "utf-8",
  });
  return { code: r.status, out: r.stdout, err: r.stderr, waits: (r.stderr.match(/slept/g) ?? []).length };
}
const GIVES = 'shift 4; exec "$@"';

test("a vault that refuses ends the wait at once with its own message", () => {
  const r = wait({ run: "echo no key >&2; exit 1", cast: "echo 'Ask first: waiting on a decision' >&2; exit 3" });
  expect(r).toMatchObject({ code: 0, waits: 0 });
  expect(r.err).toContain("the vault gave no key: Ask first: waiting on a decision");
  expect(r.out.trim()).toBe("behind");
});

test("a count that fails while the vault still gives the key is asked again until the limit", () => {
  const r = wait({ run: "exit 1", cast: GIVES });
  expect(r).toMatchObject({ code: 0, waits: 3 });
  expect(r.out).toContain("behind");
});

test("enough Macs on the version end the wait", () => {
  expect(wait({ run: `echo '{ "total": 10, "current": 9 }'`, cast: "exit 1" })).toMatchObject({ code: 0, waits: 0 });
});
