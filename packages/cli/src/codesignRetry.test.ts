// A release's signing asks again while Apple's timestamp service is away, and only then (scripts/codesign.sh, dp-11486).
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codesign-retry-"));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
const scripts = path.join(import.meta.dir, "../scripts");
const AWAY = "x: The timestamp service is not available.";

/** Signs with a codesign that fails `fails` times saying `says`, then works. */
function sign(fails: number, says: string) {
  const calls = path.join(dir, `calls-${Math.random().toString(36).slice(2)}`);
  const fake = `${calls}.sh`;
  fs.writeFileSync(calls, "");
  fs.writeFileSync(fake, `#!/bin/bash\nprintf '%s\\n' "$*" >> "${calls}"\n[ "$(wc -l < "${calls}")" -gt ${fails} ] && exit 0\necho "${says}" >&2\nexit 3\n`, { mode: 0o755 });
  const r = spawnSync(path.join(scripts, "codesign.sh"), ["--sign", "Developer ID: A B", "a file"], { encoding: "utf8", env: { ...process.env, CODESIGN: fake, CODESIGN_RETRY_SECONDS: "0" } });
  return { status: r.status, said: r.stderr, calls: fs.readFileSync(calls, "utf8").trim().split("\n") };
}

test("a timestamp service that comes back signs the file, with the same arguments each time", () => {
  const r = sign(2, AWAY);
  expect(r.status).toBe(0);
  expect(r.calls).toEqual(Array(3).fill("--sign Developer ID: A B a file"));
});

test("one that stays away fails after five tries, and any other error at once, each in codesign's own words", () => {
  const away = sign(99, AWAY);
  expect([away.status, away.calls.length]).toEqual([3, 5]);
  expect(away.said.trim().split("\n").at(-1)).toBe(AWAY);
  const other = sign(99, "x: no identity found");
  expect([other.status, other.calls.length, other.said]).toEqual([3, 1, "x: no identity found\n"]);
});

test("nothing that signs for a release calls codesign past it", () => {
  for (const file of ["build-binaries.sh", "build-with-native.ts", "imsg-release.ts"]) {
    const text = fs.readFileSync(path.join(scripts, file), "utf8");
    expect(text.split("\n").filter((l) => /codesign"?[ ,]/.test(l) && /--force|argv\)/.test(l) && !/codesign\.sh/.test(l))).toEqual([]);
  }
});
