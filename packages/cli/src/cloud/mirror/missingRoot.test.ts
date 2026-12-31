// A registered folder that is gone from this machine (deleted, or on a disk
// that is not mounted): it is skipped with one note, the rest of the mirror
// and the launch go on, and the host keeps what it holds for that project.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProjectDirName } from "../../projectPathResolver";
import { readMcpSources } from "../hostTools";
import { mirrorForPrepare } from "../prepare";
import { applyMirrorBundle, mirrorVerifyAnswer, readStamp, verifyMirrorStamp } from "./apply";
import { parseMirrorBundle } from "./bundle";
import { pullHostMemory } from "./memoryBack";
import { readProjectRegistrations, registerProjectContext, unregisterProjectContext } from "./projectRefresh";
import { buildHomeMirror, mirrorHomeToHost, resetBuildCache, runMirrorTick, type MirrorDeps } from "./push";
import type { LocalMirrorStamps } from "./laptopStamps";

let dir: string, local: string, remote: string, app: string, gone: string, away: string, appTarget: string, goneTarget: string, file: string;
let host: { address: string; user: string; keyPath: string; homeDir: string; remoteBaseDir: string };
let deps: Partial<MirrorDeps>;
let logged: string[];
const config = { user_id: "u" };
const write = (root: string, rel: string, text: string) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const memoryOf = (root: string) => `.claude/projects/${claudeProjectDirName(root)}/memory/MEMORY.md`;
const rows = () => readProjectRegistrations(host, file);
const leave = () => fs.renameSync(gone, away);

beforeEach(async () => {
  resetBuildCache();
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-missing-")));
  local = path.join(dir, "laptop"); remote = path.join(dir, "host");
  app = path.join(local, "src/app"); gone = path.join(local, "disk/gone"); away = path.join(dir, "unmounted");
  appTarget = path.join(remote, "work/app"); goneTarget = path.join(remote, "disk-work/gone");
  file = path.join(dir, "registrations.json");
  host = { address: "test.invalid", user: "u", keyPath: "/unused", homeDir: remote, remoteBaseDir: path.join(remote, "work") };
  write(local, ".gitconfig", "");
  write(app, "AGENTS.md", "app rules\n");
  write(app, "docs/old.md", "old\n");
  write(gone, "AGENTS.md", `Read ${local}/tools/run.md, ${local}/notes.md and ${local}/.shared/rules.md\n`);
  write(gone, "docs/kept.md", "kept\n");
  write(gone, ".mcp.json", JSON.stringify({ mcpServers: { file: { command: "npx" } } }));
  // Reached only through the folder that goes away: its parent's instructions and a file it refers to.
  write(local, "disk/AGENTS.md", "parent rules\n");
  write(local, "tools/run.md", "how to run\n");
  write(local, "notes.md", "notes\n");
  write(local, ".shared/rules.md", "shared rules\n");
  write(local, memoryOf(gone), `Remember ${gone}/docs\n`);
  write(local, ".claude.json", JSON.stringify({ projects: { [gone]: { mcpServers: { scoped: { command: "npx", args: [gone] } } } } }));
  for (const t of [appTarget, goneTarget]) fs.mkdirSync(t, { recursive: true });
  await registerProjectContext(host, app, appTarget, { file });
  await registerProjectContext(host, gone, goneTarget, { file });
  let stamps: LocalMirrorStamps = {};
  logged = [];
  deps = {
    listHosts: async () => [host],
    readConfig: () => config,
    readProjects: rows,
    retireProjects: async (h, roots) => { for (const root of roots) await unregisterProjectContext(h, root, { file }); },
    readLocalStamps: () => structuredClone(stamps),
    writeLocalStamps: (next) => { stamps = next; },
    log: (m) => logged.push(m),
    build: (opts) => buildHomeMirror({ ...opts, home: local, deviceId: "d", gitEnv: { GIT_CONFIG_GLOBAL: path.join(local, ".gitconfig"), GIT_CONFIG_NOSYSTEM: "1" } }),
    readStamp: () => mirrorVerifyAnswer(remote),
    push: async (_host, bytes) => {
      const result = await applyMirrorBundle(await parseMirrorBundle(bytes), { home: remote, configUserId: "u", previousStamp: readStamp(remote), refresh: () => {} });
      return { pushed: true, hash: result.hash, result };
    },
  };
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const launch = (lines: string[], localGitRoot = app) => mirrorForPrepare(host, "i-1", (m) => lines.push(m), { config, localGitRoot, mirror: (h, o) => mirrorHomeToHost(h, { ...o, deps }) });
const tick = (verifyRemote = false) => runMirrorTick({ reason: "test", onlyIfChanged: !verifyRemote, verifyRemote }, deps);
const held = () => ({
  rules: read(goneTarget, "AGENTS.md"), doc: read(goneTarget, "docs/kept.md"), mcp: read(goneTarget, ".mcp.json"),
  parent: read(remote, "disk-work/AGENTS.md"), references: ["tools/run.md", "notes.md", ".shared/rules.md"].map((rel) => read(remote, rel)),
  memory: read(remote, memoryOf(goneTarget)), scoped: JSON.parse(read(remote, ".claude.json")).projects[goneTarget],
});

test("a launch skips a registered folder that is gone with one note, mirrors the rest, and leaves the host's copy alone", async () => {
  await launch([]);
  const before = held();
  leave();
  write(app, "AGENTS.md", "app rules, edited\n");
  fs.unlinkSync(path.join(app, "docs/old.md"));
  const lines: string[] = [];
  expect(await launch(lines)).toContain("mirrored");
  expect(lines.filter((l) => l.includes(gone))).toEqual([`skipped ${gone}: no such folder on this machine; the host keeps what it has for it`]);
  expect(read(appTarget, "AGENTS.md")).toBe("app rules, edited\n");
  expect(fs.existsSync(path.join(appTarget, "docs/old.md"))).toBe(false);
  expect(held()).toEqual(before);
  expect(rows().map((r) => !!r.retired)).toEqual([false, false]);

  // Memory lives in the home, so it keeps traveling.
  write(local, memoryOf(gone), "new memory\n");
  expect(await launch([])).toContain("mirrored");
  expect(read(remote, memoryOf(goneTarget))).toBe("new memory\n");
  expect(verifyMirrorStamp(remote)?.complete).toBe(true);
});

test("the standing mirror goes on, says so once, and picks the folder up when it is back", async () => {
  expect((await tick()).pushed).toHaveLength(1);
  const before = held();
  leave();
  expect((await tick()).failed).toEqual([]);
  write(app, "AGENTS.md", "edited\n");
  expect((await tick()).pushed).toHaveLength(1);
  expect((await tick(true)).failed).toEqual([]);
  expect(logged.filter((l) => l.startsWith(`skipped ${gone}:`))).toHaveLength(1);
  expect(held()).toEqual(before);
  fs.renameSync(away, gone);
  expect((await tick()).pushed).toHaveLength(1);
  write(gone, "docs/kept.md", "edited after it came back\n");
  expect((await tick()).pushed).toHaveLength(1);
  expect(read(goneTarget, "docs/kept.md")).toBe("edited after it came back\n");
  leave();
  await tick();
  expect(logged.filter((l) => l.startsWith(`skipped ${gone}:`))).toHaveLength(2);
});

test("a listed key changed while its folder was gone reaches the host when the folder is back", async () => {
  deps.readConfig = () => ({ ...config, cloud_mirror_include: "disk/gone/conf/token" });
  write(gone, "conf/token", "v1\n");
  await tick();
  expect(read(goneTarget, "conf/token")).toBe("v1\n");
  leave();
  write(app, "AGENTS.md", "edited\n");
  expect((await tick()).pushed).toHaveLength(1);
  expect(readStamp(remote)?.files["disk-work/gone/conf/token"]?.held).toBe(true);
  fs.renameSync(away, gone);
  write(gone, "conf/token", "v2\n");
  await tick();
  expect(read(goneTarget, "conf/token")).toBe("v2\n");
});

test("ENOTDIR counts as gone too: a parent that became a file, and a file where the folder was", async () => {
  leave();
  fs.writeFileSync(gone, "a file now");
  expect(await launch([])).toContain("mirrored");
  fs.rmSync(path.dirname(gone), { recursive: true });
  fs.writeFileSync(path.dirname(gone), "a file now");
  resetBuildCache();
  await launch([]);
  expect((await tick(true)).failed).toEqual([]);
});

test("the folder this launch is for fails loudly when it is gone, registered or not", async () => {
  leave();
  await expect(launch([], gone)).rejects.toThrow(`config mirror failed: the folder this launch is for is gone: ${gone}`);
  await expect(launch([], path.join(local, "src/never"))).rejects.toThrow("the folder this launch is for is gone");
});

test.skipIf(process.getuid?.() === 0)("a registered folder that cannot be read still fails", async () => {
  fs.chmodSync(path.dirname(gone), 0o000);
  try { await expect(launch([])).rejects.toThrow(/EACCES/); } finally { fs.chmodSync(path.dirname(gone), 0o755); }
});

test("the other readers of the registrations cope with a folder that is gone", async () => {
  leave();
  const mcp = readMcpSources(local, {}, rows());
  expect(mcp.mappings).toContainEqual({ from: gone, to: goneTarget });
  expect(Object.keys(mcp.claudeProjects)).toEqual([gone]);
  const rel = `${path.posix.dirname(memoryOf(goneTarget))}/new.md`;
  const pulled = await pullHostMemory({ laptopHome: local, hostHome: remote, projects: rows(), stamp: null, read: async (_dirs, want) => [{ rel, sha: "s", mtime: 1, ...(want.includes(rel) ? { content: `See ${goneTarget}/docs\n` } : {}) }] });
  expect(pulled.written).toBe(1);
  expect(read(local, `${path.posix.dirname(memoryOf(gone))}/new.md`)).toBe(`See ${gone}/docs\n`);
  expect(fs.existsSync(gone)).toBe(false);
});

for (const repo of [false, true]) test(`a gone folder whose target sits inside a present project's is held too (${repo ? "git" : "plain"})`, async () => {
  await unregisterProjectContext(host, goneTarget, { file });
  goneTarget = path.join(appTarget, "sub/gone");
  fs.mkdirSync(goneTarget, { recursive: true });
  await registerProjectContext(host, gone, goneTarget, { file });
  await launch([]);
  if (repo) for (const root of [appTarget, goneTarget]) {
    execFileSync("git", ["init", "-q", root]);
    execFileSync("git", ["-C", root, "add", "AGENTS.md", "docs"]);
  }
  leave();
  fs.unlinkSync(path.join(app, "docs/old.md"));
  await launch([]);
  for (const rel of ["AGENTS.md", "docs/kept.md", ".mcp.json"]) expect(fs.existsSync(path.join(goneTarget, rel))).toBe(true);
  expect(fs.existsSync(path.join(appTarget, "docs/old.md"))).toBe(repo);
});

test("what changed here while the folder was away lands when it is back; what the host edited meanwhile is still a conflict", async () => {
  write(gone, "docs/dropped.md", "dropped\n");
  write(gone, "docs/both.md", "both\n");
  await tick();
  leave();
  write(goneTarget, "docs/both.md", "host edit\n");
  await tick();
  // A host edit to a held file is nobody's conflict while it is held, and the host stays in step.
  expect(verifyMirrorStamp(remote)?.complete).toBe(true);
  expect(await tick(true)).toEqual({ pushed: [], failed: [], skipped: ["u@test.invalid"] });
  write(away, "docs/kept.md", "edited while away\n");
  fs.unlinkSync(path.join(away, "docs/dropped.md"));
  fs.renameSync(away, gone);
  expect((await tick()).failed).toHaveLength(1);
  expect(read(goneTarget, "docs/kept.md")).toBe("edited while away\n");
  expect(fs.existsSync(path.join(goneTarget, "docs/dropped.md"))).toBe(false);
  expect(read(goneTarget, "docs/both.md")).toBe("host edit\n");
});

test("a file the gone folder never named is pruned as always, in the same push", async () => {
  write(app, "AGENTS.md", `Read ${local}/tools/other.md\n`);
  write(local, "tools/other.md", "other\n");
  await launch([]);
  leave();
  write(app, "AGENTS.md", "app rules\n");
  fs.unlinkSync(path.join(local, "tools/other.md"));
  await launch([]);
  expect(fs.existsSync(path.join(remote, "tools/other.md"))).toBe(false);
  expect(read(remote, "tools/run.md")).toBe("how to run\n");
});

test("a host stamped before stamps said who named a file keeps every file the gone folder may have named, on every later push", async () => {
  await launch([]);
  const before = held();
  const stamp = readStamp(remote)!;
  delete stamp.named_by;
  write(remote, ".codecast/mirror.json", JSON.stringify(stamp));
  leave();
  for (const text of ["one\n", "two\n"]) { write(app, "AGENTS.md", text); await launch([]); expect(held()).toEqual(before); }
});

test("retiring a held registration ends the hold", async () => {
  await launch([]);
  leave();
  await launch([]);
  await unregisterProjectContext(host, goneTarget, { file });
  await launch([]);
  expect(read(goneTarget, "docs/kept.md")).toBe("kept\n");
  expect(fs.existsSync(path.join(remote, "tools/run.md"))).toBe(false);
  expect(Object.values(readStamp(remote)!.files).some((f) => f.held)).toBe(false);
});

test("a host that never had the folder registered is not stopped by a server scoped to it", async () => {
  await unregisterProjectContext(host, goneTarget, { file });
  leave();
  expect(await launch([])).toContain("mirrored");
});

// Every project under home names ~/AGENTS.md, app and gone both name their shared parent's, and gone alone names ~/.claude/notes.md.
const SENT_ANYWAY = ["AGENTS.md", ".claude/skills/zed/SKILL.md", "disk/AGENTS.md"];
async function withSharedFiles() {
  const near = path.join(local, "disk/near");
  write(near, "AGENTS.md", "near rules\n");
  fs.mkdirSync(path.join(remote, "disk-work/near"), { recursive: true });
  await registerProjectContext(host, near, path.join(remote, "disk-work/near"), { file });
  write(local, "AGENTS.md", "home rules\n");
  write(local, ".claude/skills/zed/SKILL.md", "zed\n");
  write(local, ".claude/notes.md", "claude notes\n");
  write(gone, "AGENTS.md", `Read ${local}/.claude/skills/zed/SKILL.md, ${local}/.claude/notes.md and ${local}/tools/run.md\n`);
}
const onHost = (rel: string) => fs.existsSync(path.join(remote, rel.replace(/^disk\//, "disk-work/")));

for (const via of ["launch", "tick"] as const) test(`a file still sent after the folder went, then deleted here, leaves the host (${via})`, async () => {
  const go = async () => { if (via === "launch") await launch([]); else expect((await tick()).failed).toEqual([]); };
  await withSharedFiles();
  await go();
  leave();
  await go();
  for (const rel of [...SENT_ANYWAY, ".claude/notes.md", "tools/run.md"]) expect([rel, onHost(rel)]).toEqual([rel, true]);
  for (const rel of SENT_ANYWAY) fs.unlinkSync(path.join(local, rel));
  await go();
  for (const rel of SENT_ANYWAY) expect([rel, onHost(rel)]).toEqual([rel, false]);
  for (const rel of [".claude/notes.md", "tools/run.md"]) expect([rel, onHost(rel)]).toEqual([rel, true]);
  expect(read(goneTarget, "docs/kept.md")).toBe("kept\n");
});

test("a home file deleted here in the very push that finds the folder gone leaves the host too", async () => {
  await withSharedFiles();
  await launch([]);
  leave();
  for (const rel of ["AGENTS.md", ".claude/skills/zed/SKILL.md"]) fs.unlinkSync(path.join(local, rel));
  await launch([]);
  for (const rel of ["AGENTS.md", ".claude/skills/zed/SKILL.md"]) expect([rel, onHost(rel)]).toEqual([rel, false]);
  expect(onHost(".claude/notes.md")).toBe(true);
});

test("a ~/.local/bin file only the gone folder brought in is held; a script the home sends still leaves when deleted here", async () => {
  // The home walk sends only portable scripts from there; the rest travel because a project names them.
  const named = [".local/bin/tool.py", ".local/bin/README.md"];
  for (const rel of named) write(local, rel, "print(1)\n");
  write(local, ".local/bin/run", "#!/bin/sh\necho run\n");
  write(gone, "AGENTS.md", `Read ${[...named, ".local/bin/run", "tools/run.md"].map((rel) => `${local}/${rel}`).join(" and ")}\n`);
  await launch([]);
  for (const rel of [...named, ".local/bin/run"]) expect([rel, onHost(rel)]).toEqual([rel, true]);
  leave();
  await launch([]);
  for (const rel of [...named, ".local/bin/run"]) expect([rel, onHost(rel)]).toEqual([rel, true]);
  fs.unlinkSync(path.join(local, ".local/bin/run"));
  await launch([]);
  expect(onHost(".local/bin/run")).toBe(false);
  for (const rel of named) expect([rel, onHost(rel)]).toEqual([rel, true]);
});
