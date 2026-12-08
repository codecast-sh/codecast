import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { BACKEND_METHODS } from "@platform/imsg/messages";
import { buildImsgRelease, verifyImsgRelease } from "../../scripts/imsg-release.js";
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
