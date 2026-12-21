import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command } from "commander";
import { cachedFoundationTempDir, canonicalUdid, completeTapArgs, createInputBoundary, inputStateDir, requireAxeVersion, simOperationLockPath, unwrapAxeRead } from "./inputTransport.js";
import { registerSimCommand } from "./cli.js";
import type { PublishDeps } from "../castApi.js";
import { assertDefaultDeviceSet, axe, simctl, type RunResult } from "./simctl.js";

const U = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });
function temp() { const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cast-input-")); dirs.push(dir); return dir; }
function envelope(command: string, result: unknown): RunResult {
  return { ok: true, status: 0, stderr: "", stdout: JSON.stringify({
    schema: "axe.output.command-result", schemaVersion: "1", command, didError: false, data: { result },
  }) };
}

test.each([
  { stdout: "2.3.0\n", status: 0, accepted: true },
  // Homebrew's /opt/homebrew/bin/axe --version, captured on pl1327-mac.
  { stdout: "v2.3.0\n", status: 0, accepted: true },
  { stdout: " \tv2.3.0\r\n", status: 0, accepted: true },
  { stdout: "v2.3.0\n", status: 1, accepted: false },
  { stdout: "2.3.1\n", status: 0, accepted: false },
  { stdout: "v2.3.1\n", status: 0, accepted: false },
  { stdout: "v2.3.00\n", status: 0, accepted: false },
  { stdout: "vv2.3.0\n", status: 0, accepted: false },
  { stdout: "V2.3.0\n", status: 0, accepted: false },
  { stdout: "v2.3.0-beta\n", status: 0, accepted: false },
  { stdout: "AXe v2.3.0\n", status: 0, accepted: false },
  { stdout: "v2.3.0\nunexpected output\n", status: 0, accepted: false },
  { stdout: "", status: 0, accepted: false },
])("AXe version transport accepts only the pinned release with an optional v: %j", ({ stdout, status, accepted }) => {
  const root = temp(), bin = path.join(root, "axe"), calls = path.join(root, "calls");
  const output = path.join(root, "version.txt");
  fs.writeFileSync(output, stdout);
  fs.writeFileSync(bin, `#!/bin/sh
printf '%s\\n' "$@" >> '${calls}'
[ "$#" -eq 1 ] && [ "$1" = "--version" ] || exit 99
cat '${output}'
exit ${status}
`, { mode: 0o700 });
  const priorBin = process.env.AXE_BIN, priorSet = process.env.AXE_DEVICE_SET_PATH;
  try {
    process.env.AXE_BIN = bin;
    delete process.env.AXE_DEVICE_SET_PATH;
    if (accepted) expect(requireAxeVersion).not.toThrow();
    else expect(requireAxeVersion).toThrow("requires AXe 2.3.0");
    expect(fs.readFileSync(calls, "utf8")).toBe("--version\n");
  } finally {
    if (priorBin === undefined) delete process.env.AXE_BIN; else process.env.AXE_BIN = priorBin;
    if (priorSet === undefined) delete process.env.AXE_DEVICE_SET_PATH; else process.env.AXE_DEVICE_SET_PATH = priorSet;
  }
});

test("Foundation cache preserves its exact path spelling across fresh CLI processes without another probe", () => {
  const root = temp(), target = temp(), alias = path.join(root, "alias"), cache = path.join(root, "private", "cache.json");
  fs.symlinkSync(target, alias);
  let probes = 0;
  expect(cachedFoundationTempDir(cache, "/Xcode/A", alias, () => { probes++; return alias; })).toBe(alias);
  expect(cachedFoundationTempDir(cache, "/Xcode/A", alias, () => { throw new Error("unexpected probe"); })).toBe(alias);
  expect(probes).toBe(1);
  expect(fs.statSync(cache).mode & 0o777).toBe(0o600);
  const modulePath = new URL("./inputTransport.ts", import.meta.url).pathname;
  const child = Bun.spawnSync([process.execPath, "-e",
    `import { cachedFoundationTempDir } from ${JSON.stringify(modulePath)};
     console.log(cachedFoundationTempDir(${JSON.stringify(cache)}, "/Xcode/A", ${JSON.stringify(alias)},
       () => { throw new Error("cold process must reuse the saved Foundation result"); }));`],
  { stdout: "pipe", stderr: "pipe" });
  expect(child.exitCode).toBe(0);
  expect(child.stderr.toString()).toBe("");
  expect(child.stdout.toString().trim()).toBe(alias);
});

test("Foundation cache invalidates on Xcode, temporary directory and symlink-target changes", () => {
  const root = temp(), one = temp(), two = temp(), alias = path.join(root, "alias");
  const cache = path.join(root, "private", "cache.json");
  let probes = 0;
  const read = (developer: string, directory: string) =>
    cachedFoundationTempDir(cache, developer, directory, () => { probes++; return directory; });
  read("/Xcode/A", one); read("/Xcode/A", one);
  expect(probes).toBe(1);
  read("/Xcode/B", one); expect(probes).toBe(2);
  read("/Xcode/B", two); expect(probes).toBe(3);
  fs.symlinkSync(one, alias); read("/Xcode/B", alias); expect(probes).toBe(4);
  fs.unlinkSync(alias); fs.symlinkSync(two, alias);
  read("/Xcode/B", alias); expect(probes).toBe(5);
});

test("damaged or mismatched Foundation cache is recomputed, never trusted as an absent quarantine", () => {
  const root = temp(), target = temp(), other = temp(), cache = path.join(root, "private", "cache.json");
  let probes = 0;
  const read = () => cachedFoundationTempDir(cache, "/Xcode/A", target, () => { probes++; return target; });
  read();
  const saved = fs.readFileSync(cache, "utf8");
  for (const bytes of ["{broken", "null", JSON.stringify({ ...JSON.parse(saved), directory: other }),
    JSON.stringify({ ...JSON.parse(saved), directory: "/missing-directory" })]) {
    fs.writeFileSync(cache, bytes); expect(read()).toBe(target);
  }
  expect(probes).toBe(5);
  const before = fs.readFileSync(cache);
  expect(() => cachedFoundationTempDir(cache, "/Xcode/B", target, () => other)).toThrow("does not match");
  expect(fs.readFileSync(cache)).toEqual(before);
  expect(() => cachedFoundationTempDir(cache, "/Xcode/B", target, () => { throw new Error("Swift failed"); })).toThrow("Swift failed");
  expect(fs.readFileSync(cache)).toEqual(before);
});

test("unsafe Foundation cache files refuse without probing or following links", () => {
  const root = temp(), target = temp(), cache = path.join(root, "private", "cache.json");
  const read = () => cachedFoundationTempDir(cache, "/Xcode/A", target, () => target);
  read();
  fs.chmodSync(cache, 0o644);
  expect(read).toThrow("Unsafe");
  fs.unlinkSync(cache);
  const victim = path.join(root, "untouched");
  fs.writeFileSync(victim, "unchanged");
  fs.symlinkSync(victim, cache);
  expect(read).toThrow();
  expect(fs.readFileSync(victim, "utf8")).toBe("unchanged");
});

test.each([false, true])("a cache symlink inserted during the probe never redirects publication (existing=%s)", (existing) => {
  const root = temp(), target = temp(), cache = path.join(root, "private", "cache.json");
  const victim = path.join(root, "unrelated-file");
  fs.writeFileSync(victim, "must stay untouched");
  if (existing) cachedFoundationTempDir(cache, "/Xcode/old", target, () => target);
  const result = cachedFoundationTempDir(cache, "/Xcode/new", target, () => {
    if (existing) fs.unlinkSync(cache);
    fs.symlinkSync(victim, cache);
    return target;
  });
  expect(result).toBe(target);
  expect(fs.readFileSync(victim, "utf8")).toBe("must stay untouched");
  expect(fs.lstatSync(cache).isSymbolicLink()).toBe(false);
  expect(JSON.parse(fs.readFileSync(cache, "utf8")).directory).toBe(target);
  expect(fs.readdirSync(path.dirname(cache))).toEqual(["cache.json"]);
});

test("one stdin dispatch uses the same verbose AXe transport, not argv text", async () => {
  const calls: Array<{ args: string[]; opts: unknown }> = [];
  const boundary = createInputBoundary(U, "--literal text", (args, opts) => {
    calls.push({ args: [...args], opts: structuredClone(opts) });
    return envelope("type", { outcome: "enqueuedAndDrained" });
  });
  await boundary.dispatch(["type", "--stdin", "--udid", U]);
  expect(calls).toEqual([{ args: ["type", "--stdin", "--udid", U, "--verbose", "--output", "json"],
    opts: { timeoutMs: 120_000, input: "--literal text" } }]);
});

test("held tap dispatches the exact complete Touch once with its verbose receipt enabled", async () => {
  const calls: string[][] = [];
  const boundary = createInputBoundary(U, undefined, (args) => {
    calls.push([...args]); return envelope("touch", {});
  });
  const args = completeTapArgs(38, 66, 1.2);
  await boundary.dispatch([...args, "--udid", U]);
  expect(calls).toEqual([["touch", "-x", "38", "-y", "66", "--down", "--up", "--delay", "1.2",
    "--udid", U, "--verbose", "--output", "json"]]);
  expect(completeTapArgs(38, 66)).toEqual(["tap", "-x", "38", "-y", "66"]);
  for (const hold of [0, -1, 11, Infinity, NaN]) expect(() => completeTapArgs(38, 66, hold)).toThrow();
  expect(() => completeTapArgs(NaN, 66)).toThrow();
});

test("inherited alternate device sets refuse both transports before any native command", () => {
  const prior = process.env.AXE_DEVICE_SET_PATH;
  try {
    process.env.AXE_DEVICE_SET_PATH = "/not-the-custody-device-set";
    expect(() => axe(["tap", "-x", "1", "-y", "1", "--udid", U])).toThrow("default simulator device set");
    expect(() => simctl(["boot", U])).toThrow("default simulator device set");
  } finally {
    if (prior === undefined) delete process.env.AXE_DEVICE_SET_PATH;
    else process.env.AXE_DEVICE_SET_PATH = prior;
  }
  expect(() => assertDefaultDeviceSet({ AXE_DEVICE_SET_PATH: "" })).not.toThrow();
});

test("bounded fresh reads have no input and reject another device", async () => {
  const calls: string[][] = [];
  const boundary = createInputBoundary(U, undefined, (args, opts) => {
    calls.push([...args]); expect(opts?.timeoutMs).toBe(5_000);
    return args[0] === "displays" ? envelope("displays", { requestedSimulatorUDID: U })
      : { ok: true, status: 0, stderr: "", stdout: '[{"type":"Application"}]' };
  });
  expect(await boundary.readDisplay(U)).toEqual({ requestedSimulatorUDID: U });
  expect(await boundary.readUi(U)).toEqual([{ type: "Application" }]);
  expect(() => boundary.readDisplay("other")).toThrow("target changed");
  expect(calls.map((c) => c[0])).toEqual(["displays", "describe-ui"]);
});

test("bad read envelopes never become fresh proof", () => {
  expect(() => unwrapAxeRead(envelope("tap", {}), "displays")).toThrow();
  expect(() => unwrapAxeRead({ ...envelope("displays", {}), ok: false }, "displays")).toThrow();
  expect(() => unwrapAxeRead({ ok: true, status: 0, stdout: "ready", stderr: "" }, "displays")).toThrow();
});

test("state is private, canonical, persistent outside the custody lock", () => {
  const root = temp(), env = { SIM_STATE_DIR: root };
  const dir = inputStateDir(U.toLowerCase(), env);
  expect(dir).toBe(path.join(root, U));
  expect(simOperationLockPath(U, env)).toBe(path.join(dir, "operation.lock"));
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  fs.writeFileSync(path.join(dir, "stop.json"), "preserved");
  expect(fs.readFileSync(path.join(inputStateDir(U, env), "stop.json"), "utf8")).toBe("preserved");
  expect(() => canonicalUdid("../../other")).toThrow();
  fs.chmodSync(dir, 0o755);
  expect(() => inputStateDir(U, env)).toThrow("private");
});

test("input state respects the shared CODECAST_DIR resolver instead of escaping to HOME", () => {
  const prior = process.env.CODECAST_DIR;
  const root = temp();
  try {
    process.env.CODECAST_DIR = root;
    expect(inputStateDir(U, { HOME: temp() })).toBe(path.join(root, "sim", "input", U));
  } finally {
    if (prior === undefined) delete process.env.CODECAST_DIR;
    else process.env.CODECAST_DIR = prior;
  }
});

test("named custody, recover and effect evidence are real cast sim command options", () => {
  const program = new Command();
  registerSimCommand(program, {} as PublishDeps);
  const sim = program.commands.find((c) => c.name() === "sim")!;
  const command = (name: string) => sim.commands.find((c) => c.name() === name)!;
  expect(command("acquire").options.some((o) => o.long === "--name")).toBe(true);
  expect(command("recover").options.some((o) => o.long === "--reboot" && o.mandatory)).toBe(true);
  for (const name of ["tap", "type", "scroll", "swipe", "button", "axe"])
    expect(command(name).options.some((o) => o.long === "--expect-label")).toBe(true);
  expect(command("tap").options.some((o) => o.long === "--hold")).toBe(true);
});
