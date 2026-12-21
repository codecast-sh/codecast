import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BACKEND_METHODS } from "@platform/imsg/messages";
import { buildImsgRelease, imsgSourceCommit, reuseImsgRelease, verifyImsgRelease, type ImsgRecord } from "../../scripts/imsg-release.js";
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

/** Serves `root` over http from another process: curl runs synchronously, so an in-process server could not answer. */
async function serveDir(root: string): Promise<{ base: string; stop: () => void }> {
  const server = Bun.spawn(["python3", "-u", "-m", "http.server", "0", "--bind", "127.0.0.1", "--directory", root], { stdout: "pipe", stderr: "ignore" });
  const reader = server.stdout.getReader();
  let seen = "";
  while (!/port (\d+)/.test(seen)) {
    const { value, done } = await reader.read();
    if (done) throw new Error(`http.server exited: ${seen}`);
    seen += new TextDecoder().decode(value);
  }
  reader.releaseLock();
  return { base: `http://127.0.0.1:${seen.match(/port (\d+)/)![1]}`, stop: () => server.kill() };
}

describe("reusing the signed imsg a release already published from the same source", () => {
  const commit = "a".repeat(40);
  const identity = "Developer ID Application: Test (TEAM123456)";
  const env = { CODECAST_SIGN_IDENTITY: identity };
  const left = (dir: string) => fs.readdirSync(dir).sort();

  /** A published imsg: its bytes at imsg/<sha256>/imsg and its record at imsg/source/<commit>.json. */
  function publish(root: string, source = commit): ImsgRecord {
    const bytes = Buffer.from("signed imsg bytes");
    const record = { version: "0.2.0+aaaaaaaaaaaa", sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
    fs.mkdirSync(path.join(root, "imsg", record.sha256), { recursive: true });
    fs.writeFileSync(path.join(root, "imsg", record.sha256, "imsg"), bytes);
    fs.mkdirSync(path.join(root, "imsg", "source"), { recursive: true });
    fs.writeFileSync(path.join(root, "imsg", "source", `${source}.json`), JSON.stringify(record));
    return record;
  }

  test("takes the published bytes and record, proves them with this release's identity, and marks the source", async () => {
    const root = tmp();
    const record = publish(root);
    const server = await serveDir(root);
    try {
      const outDir = tmp();
      const asked: unknown[] = [];
      const reused = reuseImsgRelease(outDir, commit, {
        env,
        base: server.base,
        verify: (dir, expectations) => {
          asked.push(expectations);
          const bytes = fs.readFileSync(path.join(dir, "imsg"));
          expect(createHash("sha256").update(bytes).digest("hex")).toBe(record.sha256);
          return JSON.parse(fs.readFileSync(path.join(dir, "imsg.json"), "utf8"));
        },
      });
      expect(reused).toEqual(record);
      expect(asked).toEqual([{ identity }]);
      expect(left(outDir)).toEqual(["imsg", "imsg.json", "imsg.source"]);
      expect(JSON.parse(fs.readFileSync(path.join(outDir, "imsg.json"), "utf8"))).toEqual(record);
      expect(fs.readFileSync(path.join(outDir, "imsg.source"), "utf8")).toBe(`${commit}\n`);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("a source never published, a signature not this release's, or no signing identity leaves nothing behind", async () => {
    const root = tmp();
    publish(root);
    const server = await serveDir(root);
    try {
      const missDir = tmp();
      expect(reuseImsgRelease(missDir, "b".repeat(40), { env, base: server.base })).toBeNull();
      expect(left(missDir)).toEqual([]);

      const otherDir = tmp();
      const refuse = () => {
        throw new Error("imsg is signed by someone else");
      };
      expect(reuseImsgRelease(otherDir, commit, { env, base: server.base, verify: refuse })).toBeNull();
      expect(left(otherDir)).toEqual([]);

      const unsignedDir = tmp();
      expect(reuseImsgRelease(unsignedDir, commit, { env: { CODECAST_SKIP_SIGN: "1" }, base: server.base, verify: refuse })).toBeNull();
      expect(left(unsignedDir)).toEqual([]);
    } finally {
      server.stop();
    }
  }, 30_000);

  function sourceCheckout(): { repo: string; head: string } {
    const repo = tmp();
    const git = (...argv: string[]) => spawnSync("git", ["-C", repo, ...argv], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x");
    return { repo, head: git("rev-parse", "HEAD").stdout.trim() };
  }

  test("a release build from a published source commit takes it without building or signing", async () => {
    const { repo, head } = sourceCheckout();
    const root = tmp();
    const record = publish(root, head);
    const server = await serveDir(root);
    try {
      const outDir = tmp();
      const built = buildImsgRelease(outDir, {
        env: { ...env, IMSG_SOURCE: repo },
        home: tmp(),
        base: server.base,
        sign: () => {
          throw new Error("signed again");
        },
        verify: (dir) => JSON.parse(fs.readFileSync(path.join(dir, "imsg.json"), "utf8")),
      });
      expect(built).toEqual(record);
      expect(fs.readFileSync(path.join(outDir, "imsg.source"), "utf8")).toBe(`${head}\n`);
    } finally {
      server.stop();
    }
  }, 30_000);

  test("only a build from an IMSG_SOURCE checkout has a source commit to reuse", () => {
    const { repo, head } = sourceCheckout();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(imsgSourceCommit({ IMSG_SOURCE: repo })).toBe(head);
    expect(imsgSourceCommit({ IMSG_SOURCE: repo, IMSG_BINARY: "/x" })).toBeNull();
    expect(imsgSourceCommit({ IMSG_SOURCE: repo, IMSG_VERSION: "1" })).toBeNull();
    expect(imsgSourceCommit({})).toBeNull();
  });
});
