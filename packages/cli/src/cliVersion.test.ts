import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pkg from "../package.json";
import { checkoutVersion, getVersion, newestReleaseTag, RUNS_FROM_SOURCE } from "./cliVersion";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function repo(): { dir: string; commit: () => void; tag: (t: string) => void } {
  const dir = mkdtempSync(path.join(tmpdir(), "cli-version-"));
  dirs.push(dir);
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-C", dir, ...a], { stdio: "pipe" });
  git("init", "-q");
  return { dir, commit: () => git("commit", "-q", "--allow-empty", "-m", "c"), tag: (t) => git("tag", "-a", t, "-m", t) };
}

describe("a source run's version (ct-112573)", () => {
  test("is the newest release tag its checkout holds, not a tag only a later commit has", () => {
    const r = repo();
    r.commit(); r.tag("v1.1.540");
    r.commit(); r.tag("v1.1.541");
    r.commit(); r.tag("other-tag");
    expect(newestReleaseTag(r.dir)).toBe("1.1.541");
    // A checkout at the older release does not claim the newer one.
    execFileSync("git", ["-C", r.dir, "checkout", "-q", "v1.1.540"], { stdio: "pipe" });
    expect(newestReleaseTag(r.dir)).toBe("1.1.540");
  });

  test("is null with no release tag, or outside a checkout, so package.json stands in", () => {
    const r = repo();
    r.commit();
    expect(newestReleaseTag(r.dir)).toBeNull();
    expect(newestReleaseTag(tmpdir())).toBeNull();
  });

  test("is package.json's when that is higher: main reaches only v1.1.300 while the releases to 1.1.535 sit off main", () => {
    const r = repo();
    r.commit(); r.tag("v1.1.300");
    expect(checkoutVersion(r.dir, "1.1.535")).toBe("1.1.535");
    r.commit(); r.tag("v1.1.536");
    expect(checkoutVersion(r.dir, "1.1.535")).toBe("1.1.536");
    r.commit(); r.tag("v1.2.0");
    expect(checkoutVersion(r.dir, "1.1.999")).toBe("1.2.0");
    expect(checkoutVersion(tmpdir(), "1.1.535")).toBe("1.1.535");
  });

  test("this test runs from source, and getVersion answers the checkout's tag (or package.json), the same each call", () => {
    expect(RUNS_FROM_SOURCE).toBe(true);
    const expected = checkoutVersion(import.meta.dir, pkg.version);
    expect(getVersion()).toBe(expected);
    expect(getVersion()).toBe(expected);
  });
});
