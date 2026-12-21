import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { COMPUTER_HELPER_ICON, codesignArgs, computerHelperEntitlements, computerHelperInfoPlist, signAndVerify } from "../../scripts/build-with-native.js";
import { IMSG_RELEASE, missingServiceMethods, resolveImsgBinary } from "../../scripts/imsg-binary.js";

const mac = process.platform === "darwin";
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "helper-msgs-"));

function plistValue(xml: string, key: string): string {
  const dir = tmp();
  const file = path.join(dir, "x.plist");
  fs.writeFileSync(file, xml);
  const lint = spawnSync("/usr/bin/plutil", ["-lint", file], { encoding: "utf8" });
  if (lint.status !== 0) throw new Error(lint.stdout + lint.stderr);
  return spawnSync("/usr/libexec/PlistBuddy", ["-c", `Print :${key}`, file], { encoding: "utf8" }).stdout.trim();
}

describe("the computer helper's Messages build", () => {
  test.skipIf(!mac)("the Info.plist asks for Automation and keeps its identity", () => {
    const xml = computerHelperInfoPlist("9.9.9");
    expect(plistValue(xml, "NSAppleEventsUsageDescription")).toContain("Messages");
    expect(plistValue(xml, "CFBundleIdentifier")).toBe("sh.codecast.computer");
    expect(plistValue(xml, "CFBundleShortVersionString")).toBe("9.9.9");
    expect(plistValue(xml, "NSAccessibilityUsageDescription")).not.toBe("");
    // The setup window and the System Settings lists show this icon.
    expect(plistValue(xml, "CFBundleIconFile")).toBe("AppIcon");
    expect(fs.existsSync(COMPUTER_HELPER_ICON)).toBe(true);
  });

  test.skipIf(!mac)("the entitlements carry Apple events and nothing else", () => {
    const xml = computerHelperEntitlements();
    expect(plistValue(xml, "com.apple.security.automation.apple-events")).toBe("true");
    expect(xml.match(/<key>/g)?.length).toBe(1);
  });

  test("the bundle signs with the runtime and its entitlements; ad hoc drops the timestamp", () => {
    expect(codesignArgs({ identity: "Dev", identifier: "sh.codecast.computer", runtime: true, entitlements: "/e.plist", target: "/a.app" })).toEqual([
      "--force", "--sign", "Dev", "--identifier", "sh.codecast.computer", "--options", "runtime", "--entitlements", "/e.plist", "--timestamp", "/a.app",
    ]);
    expect(codesignArgs({ identifier: "sh.codecast.imsg", runtime: true, entitlements: "/e.plist", target: "/imsg" })).toEqual([
      "--force", "--sign", "-", "--identifier", "sh.codecast.imsg", "--options", "runtime", "--entitlements", "/e.plist", "/imsg",
    ]);
  });

  test("signAndVerify takes entitlements only when given, so the browser icon helper is unchanged", () => {
    const calls: string[][] = [];
    signAndVerify("/icon", "sh.codecast.browser-icon", undefined, (argv) => void calls.push(argv));
    signAndVerify("/a.app", "sh.codecast.computer", "/e.plist", (argv) => void calls.push(argv));
    expect(calls[0]).not.toContain("--entitlements");
    expect(calls[0]).toContain("runtime");
    expect(calls[1]).toEqual(["--verify", "--strict", "/icon"]);
    expect(calls[2].slice(calls[2].indexOf("--entitlements"), calls[2].indexOf("--entitlements") + 2)).toEqual(["--entitlements", "/e.plist"]);
  });
});

describe("where imsg comes from", () => {
  test("a binary that does not name every client method is refused", () => {
    const file = path.join(tmp(), "imsg");
    fs.writeFileSync(file, 'x["health","listChats"]x');
    expect(missingServiceMethods(file, ["health", "listChats", "reactionsAfter"])).toEqual(["reactionsAfter"]);
  });

  test("with no checkout and no release it fails, naming each source", () => {
    const stage = tmp();
    const exec = (cmd: string) => (cmd === "gh" ? { status: 1, stdout: "", stderr: "HTTP 404" } : { status: 0, stdout: "", stderr: "" });
    expect(() => resolveImsgBinary({ stage, universal: true, env: {}, home: path.join(stage, "nohome"), exec })).toThrow(/no imsg checkout at .*\n.*gh release download ashot\/imsg@v\d/);
  });

  test("a release whose bytes do not match the pin is refused", () => {
    const stage = tmp();
    const exec = (cmd: string, argv: string[]) => {
      if (cmd === "gh") fs.writeFileSync(path.join(argv[argv.indexOf("-D") + 1], argv[argv.indexOf("-p") + 1]), "tampered");
      return { status: 0, stdout: "", stderr: "" };
    };
    expect(() => resolveImsgBinary({ stage, universal: false, env: {}, home: path.join(stage, "nohome"), exec })).toThrow(new RegExp(`pinned (${IMSG_RELEASE.sha256.arm64}|${IMSG_RELEASE.sha256.x64})`));
  });

  test.skipIf(!mac)("a single-architecture IMSG_BINARY cannot go into the universal helper", () => {
    const file = path.join(tmp(), "imsg");
    fs.copyFileSync("/usr/bin/true", file);
    const thin = path.join(tmp(), "imsg-thin");
    const arch = process.arch === "arm64" ? "arm64e" : "x86_64";
    const lipo = spawnSync("/usr/bin/lipo", [file, "-thin", arch, "-output", thin]);
    if (lipo.status !== 0) return;
    expect(() => resolveImsgBinary({ stage: tmp(), universal: true, env: { IMSG_BINARY: thin } })).toThrow(/lacks/);
  });
});
