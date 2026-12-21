import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BACKEND_METHODS } from "@platform/imsg/messages";
import { buildImsgRelease, imsgRecipeKey, imsgSourceCommit, keepImsgRelease, reuseImsgRelease, verifyImsgRelease, type ImsgRecord } from "../../scripts/imsg-release.js";
import { imsgPinDefine } from "../../scripts/build-with-native.js";

const mac = process.platform === "darwin";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "imsg-release-"));

/** A tiny universal Mach-O that names every method the client calls, the way a real imsg does. */
function fixtureImsg(): string {
  const dir = tmp();
  const methods = BACKEND_METHODS.map((name) => `\\"${name}\\"`).join(",");
  fs.writeFileSync(path.join(dir, "imsg.c"), `#include <stdio.h>\nconst char *methods = "[${methods}]";\nint main(void) { puts(methods); return 0; }\n`);
  const out = path.join(dir, "imsg");
  const cc = spawnSync("/usr/bin/clang", ["-arch", "arm64", "-arch", "x86_64", "-o", out, path.join(dir, "imsg.c")], { encoding: "utf8" });
  if (cc.status !== 0) throw new Error(cc.stderr);
  return out;
}

describe("the release imsg", () => {
  test.skipIf(!mac)("builds signed with the runtime, records its hash, verifies, and fails once a byte changes", () => {
    const outDir = tmp();
    const env = { IMSG_BINARY: fixtureImsg(), IMSG_VERSION: "9.9.9-test", CODECAST_SKIP_SIGN: "1" };
    const record = buildImsgRelease(outDir, { env, home: tmp() });

    const file = path.join(outDir, "imsg");
    const json = JSON.parse(fs.readFileSync(path.join(outDir, "imsg.json"), "utf8"));
    expect(json).toEqual(record);
    expect(json.version).toBe("9.9.9-test");
    expect(json.sha256).toBe(createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
    expect(json.size).toBe(fs.statSync(file).size);

    const info = spawnSync("/usr/bin/codesign", ["-dvv", file], { encoding: "utf8" }).stderr;
    expect(info).toContain("Identifier=sh.codecast.imsg");
    expect(info).toMatch(/flags=0x[0-9a-f]+\([^)]*runtime/);

    expect(verifyImsgRelease(outDir, { allowAdhoc: true }).sha256).toBe(json.sha256);
    expect(() => verifyImsgRelease(outDir)).toThrow(/ad hoc/);
    expect(() => verifyImsgRelease(outDir, { allowAdhoc: true, team: "WRG9THCK9Q" })).toThrow(/team/);

    const bytes = fs.readFileSync(file);
    const at = bytes.indexOf('"health"') + 1;
    bytes[at] ^= 0x01;
    fs.writeFileSync(file, bytes);
    expect(() => verifyImsgRelease(outDir, { allowAdhoc: true })).toThrow(/sha256/);

    // Even with imsg.json rewritten to the changed bytes, the signature no longer seals them.
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    fs.writeFileSync(path.join(outDir, "imsg.json"), JSON.stringify({ ...json, sha256 }));
    expect(() => verifyImsgRelease(outDir, { allowAdhoc: true })).toThrow(/codesign --verify/);
  }, 60_000);

  test.skipIf(!mac)("an imsg.json naming other bytes fails verify", () => {
    const outDir = tmp();
    buildImsgRelease(outDir, { env: { IMSG_BINARY: fixtureImsg(), IMSG_VERSION: "t", CODECAST_SKIP_SIGN: "1" }, home: tmp() });
    const record = JSON.parse(fs.readFileSync(path.join(outDir, "imsg.json"), "utf8"));
    fs.writeFileSync(path.join(outDir, "imsg.json"), JSON.stringify({ ...record, sha256: "0".repeat(64) }));
    expect(() => verifyImsgRelease(outDir, { allowAdhoc: true })).toThrow(/imsg.json names 0{64}/);
  }, 60_000);

  test("every compile target gets the pin as a string define, empty when there is none", () => {
    const pin = '{"version":"1","sha256":"ab","size":3}';
    expect(imsgPinDefine(pin)).toEqual(["--define", `CODECAST_IMSG_PIN=${JSON.stringify(pin)}`]);
    expect(imsgPinDefine("")).toEqual(["--define", 'CODECAST_IMSG_PIN=""']);
  });
});

describe("reusing the imsg this machine signed for the same recipe", () => {
  const identity = "Developer ID Application: Test (TEAM123456)";
  const env = { CODECAST_SIGN_IDENTITY: identity };
  const left = (dir: string) => fs.readdirSync(dir).sort();
  const readRecord = (dir: string): ImsgRecord => JSON.parse(fs.readFileSync(path.join(dir, "imsg.json"), "utf8"));
  const signedAgain = () => {
    throw new Error("signed again");
  };

  /** What a fresh build leaves in outDir: the signed bytes and their record. */
  function built(bytes = "signed imsg bytes"): { outDir: string; record: ImsgRecord } {
    const outDir = tmp();
    const record = { version: "0.2.0+aaaaaaaaaaaa", sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    fs.writeFileSync(path.join(outDir, "imsg"), bytes);
    fs.writeFileSync(path.join(outDir, "imsg.json"), JSON.stringify(record));
    return { outDir, record };
  }

  test("the key covers the source commit, the identity and this repo's recipe", () => {
    const key = imsgRecipeKey("a".repeat(40), identity);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(imsgRecipeKey("a".repeat(40), identity)).toBe(key);
    expect(imsgRecipeKey("b".repeat(40), identity)).not.toBe(key);
    expect(imsgRecipeKey("a".repeat(40), "Developer ID Application: Other (OTHER12345)")).not.toBe(key);
  });

  test("a kept imsg comes back byte for byte, proved against this release's identity, and the cache holds only the newest few", () => {
    const cacheDir = tmp();
    const { outDir, record } = built();
    const entry = path.join(cacheDir, "c".repeat(64));
    keepImsgRelease(outDir, cacheDir, entry);
    expect(left(entry)).toEqual(["imsg", "imsg.json"]);

    const next = tmp();
    const asked: unknown[] = [];
    const verify = (dir: string, expectations: unknown) => {
      asked.push(expectations);
      return readRecord(dir);
    };
    expect(reuseImsgRelease(next, entry, identity, { verify })).toEqual(record);
    expect(asked).toEqual([{ identity }]);
    expect(fs.readFileSync(path.join(next, "imsg"), "utf8")).toBe("signed imsg bytes");

    for (const n of [1, 2, 3]) {
      const older = path.join(cacheDir, String(n).repeat(64));
      keepImsgRelease(built(`old ${n}`).outDir, cacheDir, older);
      const past = new Date(Date.now() - n * 60_000);
      fs.utimesSync(older, past, past);
    }
    keepImsgRelease(built("newest").outDir, cacheDir, path.join(cacheDir, "d".repeat(64)));
    expect(left(cacheDir)).toEqual(["1".repeat(64), "c".repeat(64), "d".repeat(64)]);
  });

  test("a kept imsg that fails the proof is dropped and leaves nothing behind; a missing one is a miss", () => {
    const cacheDir = tmp();
    const entry = path.join(cacheDir, "e".repeat(64));
    keepImsgRelease(built().outDir, cacheDir, entry);
    const outDir = tmp();
    expect(reuseImsgRelease(outDir, entry, identity, { verify: signedAgain })).toBeNull();
    expect(left(outDir)).toEqual([]);
    expect(fs.existsSync(entry)).toBe(false);
    expect(reuseImsgRelease(outDir, entry, identity)).toBeNull();
    expect(left(outDir)).toEqual([]);
  });

  function sourceCheckout(): { repo: string; head: string } {
    const repo = tmp();
    const git = (...argv: string[]) => spawnSync("git", ["-C", repo, ...argv], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    return { repo, head: git("rev-parse", "HEAD").stdout.trim() };
  }

  test("a release build whose recipe this machine signed before takes it without building or signing", () => {
    const { repo, head } = sourceCheckout();
    const cacheDir = tmp();
    const { outDir: first, record } = built();
    keepImsgRelease(first, cacheDir, path.join(cacheDir, imsgRecipeKey(head, identity)));
    const outDir = tmp();
    const options = { env: { ...env, IMSG_SOURCE: repo }, home: tmp(), cacheDir, sign: signedAgain, verify: readRecord };
    expect(buildImsgRelease(outDir, options)).toEqual(record);
    expect(left(outDir)).toEqual(["imsg", "imsg.json"]);
    // No signing identity (an ad hoc build) never takes a kept one: it builds. The empty source is no imsg checkout, so the
    // build falls back to downloading the pinned release; refusing every command keeps that off the network.
    const ran: string[] = [];
    const exec = (cmd: string) => (ran.push(cmd), { status: 1, stdout: "", stderr: "refused in test" });
    expect(() => buildImsgRelease(tmp(), { ...options, exec, env: { IMSG_SOURCE: repo, CODECAST_SKIP_SIGN: "1" } })).toThrow(/no imsg to build/);
    expect(ran).toEqual(["gh"]);
  });

  test("only a build from an IMSG_SOURCE checkout has a source commit to reuse", () => {
    const { repo, head } = sourceCheckout();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(imsgSourceCommit({ IMSG_SOURCE: repo })).toBe(head);
    expect(imsgSourceCommit({ IMSG_SOURCE: repo, IMSG_BINARY: "/x" })).toBeNull();
    expect(imsgSourceCommit({ IMSG_SOURCE: repo, IMSG_VERSION: "1" })).toBeNull();
    expect(imsgSourceCommit({})).toBeNull();
    // Uncommitted changes, tracked or new, are not the commit's bytes.
    fs.writeFileSync(path.join(repo, "edit.swift"), "// local edit\n");
    expect(imsgSourceCommit({ IMSG_SOURCE: repo })).toBeNull();
  });
});
