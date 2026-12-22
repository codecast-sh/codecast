// A registered folder that is gone from this machine (deleted, or on a disk
// that is not mounted): it is skipped with one note, the rest of the mirror
// and the launch go on, and the host keeps what it holds for that project.
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { claudeProjectDirName } from "../../projectPathResolver";
import { readMcpSources } from "../hostTools";
import { mirrorForPrepare } from "../prepare";
import { applyMirrorBundle, readStamp, verifyMirrorStamp } from "./apply";
import { parseMirrorBundle } from "./bundle";
import { pullHostMemory } from "./memoryBack";
import { readProjectRegistrations, registerProjectContext, unregisterProjectContext } from "./projectRefresh";
import { buildHomeMirror, mirrorHomeToHost, resetBuildCache, runMirrorTick, type LocalMirrorStamps, type MirrorDeps } from "./push";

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
  write(gone, "AGENTS.md", `Read ${local}/tools/run.md\n`);
  write(gone, "docs/kept.md", "kept\n");
  write(gone, ".mcp.json", JSON.stringify({ mcpServers: { file: { command: "npx" } } }));
  // Reached only through the folder that goes away: its parent's instructions and a file it refers to.
  write(local, "disk/AGENTS.md", "parent rules\n");
  write(local, "tools/run.md", "how to run\n");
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
    readStamp: async () => verifyMirrorStamp(remote),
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
  parent: read(remote, "disk-work/AGENTS.md"), reference: read(remote, "tools/run.md"),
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
