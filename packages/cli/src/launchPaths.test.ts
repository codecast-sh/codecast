import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { launchPathKeepReason, type LaunchPathDeps } from "./launchPaths.js";
import { bunWrapperScript } from "./bunIsolation.js";

let root: string;
let tree: string;
let deps: LaunchPathDeps;
const write = (file: string, value: unknown) => fs.writeFileSync(path.join(root, file), JSON.stringify(value));
const savedPrefix = () => write("conversations.json", { conversation: { sessionId: "test-session", spec: { cwd: "/project", executable: "/bin/claude", spawnPrefix: ["/bin/sh", "-c", "exec", "/bin/bun", path.join(tree, "main.ts"), "_disclaimed", "--"] } } });
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "launch-paths-"));
  tree = path.join(root, "source tree");
  fs.mkdirSync(tree);
  deps = { configDir: root, sdkDir: root, processes: async () => [], installedCast: () => null, ownArgv: [] };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test("an old daemon keeps a saved wrapper even though no process sits in that folder", async () => {
  savedPrefix();
  fs.writeFileSync(path.join(root, "daemon.pid"), "42");
  deps.processes = async () => [{ pid: 42, ppid: 1, command: "/bin/cast _daemon", startedAt: "Thu Dec 24 19:00:00 2026" }];
  expect(await launchPathKeepReason(tree, deps)).toContain("older daemon");
});
test("after the daemon updates, old saved wrappers no longer hold folders", async () => {
  savedPrefix();
  const startedAt = "Thu Dec 24 19:00:00 2026";
  fs.writeFileSync(path.join(root, "daemon.pid"), "42");
  deps.processes = async () => [{ pid: 42, ppid: 1, command: "/bin/cast _daemon", startedAt }];
  write("daemon-launch.json", { pid: 42, startedAt: Date.parse(startedAt), argv: ["/bin/cast"], freshWrapper: true });
  expect(await launchPathKeepReason(tree, deps)).toBeNull();
  write("daemon-launch.json", { pid: 42, startedAt: Date.parse(startedAt) - 1000, argv: ["/bin/cast"], freshWrapper: true });
  expect(await launchPathKeepReason(tree, deps)).toContain("older daemon");
});
test("with no running daemon, saved wrappers do not hold folders", async () => {
  savedPrefix();
  expect(await launchPathKeepReason(tree, deps)).toBeNull();
});
test("the running daemon's entry protects its source folder", async () => {
  fs.writeFileSync(path.join(root, "daemon.pid"), "42");
  deps.processes = async () => [{ pid: 42, ppid: 1, command: `/bin/bun ${path.join(tree, "main.ts")} _daemon` }];
  expect(await launchPathKeepReason(tree, deps)).toContain("running daemon");
});
test("an installed source launcher protects the checkout it references", async () => {
  const launcher = path.join(root, "cast");
  fs.writeFileSync(launcher, bunWrapperScript("/bin/bun", path.join(tree, "main.ts")));
  deps.installedCast = () => launcher;
  expect(await launchPathKeepReason(tree, deps)).toContain("installed cast launcher");
});
test("a launcher protects its checkout past an apostrophe in a comment or inside a subshell", async () => {
  const launcher = path.join(root, "cast");
  tree = fs.realpathSync(tree);
  deps.installedCast = () => launcher;
  for (const body of [`# doesn't copy the source\nexec bun "${tree}/main.ts"\n`, `(exec bun '${tree}/main.ts')\n`]) {
    fs.writeFileSync(launcher, `#!/bin/sh\n${body}`);
    expect(await launchPathKeepReason(tree, deps), body).toContain("installed cast launcher");
  }
});
test("an installed symlink protects its target", async () => {
  const target = path.join(tree, "cast");
  fs.writeFileSync(target, "binary");
  const link = path.join(root, "cast");
  fs.symlinkSync(target, link);
  deps.installedCast = () => link;
  expect(await launchPathKeepReason(tree, deps)).toContain("installed cast");
});
test("a saved executable reached through a link protects its target; a saved session folder does not", async () => {
  const alias = path.join(root, "project");
  fs.symlinkSync(tree, alias);
  write("conversations.json", { conversation: { sessionId: "test-session", spec: { cwd: alias } } });
  expect(await launchPathKeepReason(tree, deps)).toBeNull();
  fs.writeFileSync(path.join(tree, "claude"), "binary");
  write("conversations.json", { conversation: { sessionId: "test-session", spec: { cwd: "/project", executable: path.join(alias, "claude") } } });
  expect(await launchPathKeepReason(tree, deps)).toContain("saved session executable");
});
test("unreadable saved state keeps the folder until it can be checked", async () => {
  fs.writeFileSync(path.join(root, "conversations.json"), "broken json");
  expect(await launchPathKeepReason(tree, deps)).toContain("could not read session start paths");
});

test("an unreadable process table keeps the folder while the daemon pid is alive", async () => {
  fs.writeFileSync(path.join(root, "daemon.pid"), String(process.pid));
  expect(await launchPathKeepReason(tree, deps)).toContain("could not read the running daemon start path");
});
