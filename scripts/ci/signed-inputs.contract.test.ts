// Holds the scripts that sign or install downloaded programs to checking them first: the MDM installer re-signs the
// CLI it is given, and the pool host setup installs git, bun and node as root.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");

describe("build-mdm-pkg.sh", () => {
  test("checks the app identity and certificate before packaging", () => {
    const script = read("packages/electron/scripts/build-mdm-pkg.sh");
    const verify = script.indexOf('codesign --verify --deep --strict -R "$APP_RELEASE" "$APP" || fail');
    expect(verify).toBeGreaterThan(-1);
    expect(script).toContain('APP_RELEASE="=anchor apple generic and identifier \\"sh.codecast.desktop\\" and certificate leaf[subject.OU] = \\"$TEAM_ID\\""');
    expect(verify).toBeLessThan(script.indexOf("ditto --noextattr"));
    expect(script).toContain('codesign --verify --deep --strict -R "$APP_RELEASE" "$WORK/app-root/Codecast.app" || fail');
  });

  test("tests the CLI's signature against our certificate before it starts or re-signs it", () => {
    const script = read("packages/electron/scripts/build-mdm-pkg.sh");
    const verify = script.indexOf('codesign --verify --strict -R "$RELEASED" "$CLI" || fail');
    expect(verify).toBeGreaterThan(-1);
    expect(script).toContain('RELEASED="=anchor apple generic and identifier \\"sh.codecast.cli\\" and certificate leaf[subject.OU] = \\"$TEAM_ID\\""');
    expect(verify).toBeLessThan(script.indexOf('"$CLI" --version'));
    expect(verify).toBeLessThan(script.indexOf("codesign --force"));
  });
});

describe("ci-pool-hosts.sh", () => {
  const script = read("scripts/ci/ci-pool-hosts.sh");
  const dir = mkdtempSync(join(tmpdir(), "fetch-checked-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("every download on a host goes through fetch_checked with a pinned sum", () => {
    const curls = script.split("\n").filter((l) => /\bcurl -/.test(l) && !l.trim().startsWith("#"));
    expect(curls).toHaveLength(1);
    for (const tool of ["GIT", "BUN", "NODE"]) {
      expect(script).toMatch(new RegExp(`^${tool}_SHA256=[0-9a-f]{64}$`, "m"));
      expect(script).toMatch(new RegExp(`fetch_checked "https://[^"]+" "\\$${tool}_SHA256" `));
    }
  });

  test("fetch_checked keeps a file that hashes to its sum and refuses any other", () => {
    const fn = script.match(/^fetch_checked\(\) \{\n[\s\S]*?^\}$/m)![0];
    writeFileSync(join(dir, "curl"), '#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\nprintf body > "$out"\n');
    chmodSync(join(dir, "curl"), 0o755);
    const run = (sum: string) => Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${fn}\nfetch_checked https://x "$1" "$2"; echo installed`, "_", sum, join(dir, "got")], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` } });
    const good = run(new Bun.CryptoHasher("sha256").update("body").digest("hex"));
    expect(good.stdout.toString()).toContain("installed");
    const bad = run("0".repeat(64));
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout.toString()).not.toContain("installed");
    expect(existsSync(join(dir, "got"))).toBe(false);
  });

  test("a registered host is named for its pool, on a number no other machine has, and keeps a name it has", () => {
    const fn = script.match(/^shown_name\(\) \{\n[\s\S]*?^\}$/m)![0];
    const machines = [{ device_id: "a", display_name: "Codecast CI 1" }, { device_id: "b", display_name: "Codecast CI 2" }, { device_id: "new" }];
    const name = (dev: string, host: string) =>
      Bun.spawnSync(["bash", "-c", `set -euo pipefail\n${fn}\nshown_name "$1" "$2"`, "_", dev, host], { stdin: Buffer.from(JSON.stringify(machines)) }).stdout.toString().trim();
    expect(name("new", "codecast-ci-4")).toBe("Codecast CI 4");
    expect(name("new", "codecast-ci-2")).toBe("Codecast CI 3");
    expect(name("new", "codecast-ci-od-2")).toBe("Codecast CI 3");
    expect(name("a", "codecast-ci-4")).toBe("");
    expect(script.indexOf('cast devices rename "$dev" "$shown"')).toBeLessThan(script.indexOf('cast hosts rm "$id" --force'));
  });
});
