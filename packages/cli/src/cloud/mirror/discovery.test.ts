import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { collectProjectContext, collectProjectContextAsync, ContextTooLargeError, contextReferences, findContextTooLarge } from "./discovery.js";
import { collectMirrorFiles } from "./inventory.js";
import { parseJsonLoose, renderGitconfig, transformForHost } from "./transform.js";

let home: string;
let root: string;
const write = (rel: string, bytes: string | Buffer) => {
  const file = path.join(home, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
};

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "context-discovery-")));
  root = path.join(home, "src/repo");
  fs.mkdirSync(root, { recursive: true });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test("agent-managed skills and plugin runtime markers do not travel to another host", async () => {
  const runtime = [".codex/skills/.system/a/SKILL.md", ".claude/skills/synced/id/manifest.json", ".claude/plugins/cache/org/a/v1/.orphaned_at", ".claude/plugins/cache/org/a/v1/.in_use/123", ".codex/packages/standalone/current/codex-package.json", ".codex/app-server-daemon/settings.json"];
  for (const file of runtime) write(file, "runtime");
  write(".claude/plugins/cache/org/a/v1/SKILL.md", "portable plugin");
  const inventory = await collectMirrorFiles({ home, hostHome: "/home/u" });
  for (const file of runtime) expect(inventory.entries.some((entry) => entry.path === file)).toBe(false);
  expect(inventory.entries.some((entry) => entry.path === ".claude/plugins/cache/org/a/v1/SKILL.md")).toBe(true);
});

test("withinRoot never walks or sizes a home folder an instruction file names, so a worktree's copy list cannot trip the upload cap", () => {
  execFileSync("git", ["-C", root, "init", "-q"]);
  // Sparse: past the 256 MiB cap, no disk spent.
  write(".local/share/codecast/evals/snapshots/big.json", "");
  fs.truncateSync(path.join(home, ".local/share/codecast/evals/snapshots/big.json"), 300 * 1048576);
  fs.writeFileSync(path.join(root, "CLAUDE.local.md"), "Eval data: ~/.local/share/codecast/evals/ and ~/.local/share/codecast/evals/snapshots/big.json\n");
  const opts = { root, home, includeTracked: false, includeAncestors: false, tolerateMissing: true };
  expect(() => collectProjectContext(opts)).toThrow(ContextTooLargeError);
  const within = collectProjectContext({ ...opts, withinRoot: true });
  expect(within.files.map((f) => `${f.scope}:${f.relativePath}`)).toEqual(["project:CLAUDE.local.md"]);
  expect(within.skipped.every((s) => s.reason === "reference outside context roots")).toBe(true);
});

describe("portable context discovery", () => {
  test("every agent namespace keeps symlinked aliases, plugin assets and memory while runtime data stays out", async () => {
    write(".agents/skills/shared/SKILL.md", "[details](references/details.md)");
    write(".agents/skills/shared/references/details.md", "docs");
    for (const base of [".claude", ".codex", ".gemini", ".config/opencode"]) {
      fs.mkdirSync(path.join(home, base), { recursive: true });
      fs.symlinkSync(path.join(home, ".agents/skills"), path.join(home, base, "skills"));
    }
    fs.symlinkSync(path.join(home, ".agents/skills"), path.join(home, ".agents/skills/shared/cycle"));
    write(".codex/plugins/cache/plugin/skills/a/assets/image.png", Buffer.from([137, 80, 78, 71, 0, 255]));
    write(".codex/plugins/cache/plugin/.plugin-appserver/bin/large", "native runtime");
    write(".claude/scripts/worker", "#!/bin/sh\n");
    write(".claude/projects/local/memory/MEMORY.md", "remember");
    write(".claude/projects/local/transcript.jsonl", "transcript");
    write(".grok/auth.json", "secret");
    write(".grok/bundled/tool", Buffer.from([0x7f, 69, 76, 70, 1]));
    const inv = await collectMirrorFiles({ home, hostHome: "/home/u" });
    const paths = inv.entries.map((e) => e.path);
    for (const base of [".agents", ".claude", ".codex", ".gemini", ".config/opencode"]) {
      expect(paths).toContain(`${base}/skills/shared/SKILL.md`);
      expect(paths).toContain(`${base}/skills/shared/references/details.md`);
    }
    expect(paths).toContain(".codex/plugins/cache/plugin/skills/a/assets/image.png");
    expect(paths).toContain(".claude/scripts/worker");
    expect(paths).toContain(".claude/projects/local/memory/MEMORY.md");
    expect(paths.some((p) => /transcript|auth.json|large|bundled\/tool/.test(p))).toBe(false);
    expect(inv.skipped.some((s) => s.reason === "symlink cycle")).toBe(true);
  });

  test("reference closure includes interpreter args and transitive support but obeys exclusions before reading", async () => {
    write(".claude/settings.json", JSON.stringify({ statusLine: { command: `bash '${home}/src/agent-scripts/start.sh'` } }));
    write("src/agent-scripts/start.sh", `source '${home}/src/agent-scripts/helper.sh'\n`);
    write("src/agent-scripts/helper.sh", "helper");
    write(".codex/AGENTS.md", `Use ~/src/agent-scripts and ~/Library/Messages/Attachments. Read ~/.ssh/test-secret.\n`);
    write(".ssh/test-secret", "secret");
    write(".claude/skills/hidden/SKILL.md", "excluded");
    const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_exclude: ".claude/skills/hidden/**" } });
    expect(inv.entries.map((e) => e.path)).toEqual(expect.arrayContaining(["src/agent-scripts/start.sh", "src/agent-scripts/helper.sh"]));
    expect(inv.entries.some((e) => /test-secret|hidden|Library/.test(e.path))).toBe(false);
    expect(inv.skipped.some((e) => e.path.startsWith("Library/") && e.reason === "denied")).toBe(true);
    expect(contextReferences(`bun '${home}/my scripts/entry.js'`, path.join(home, "rule.md"), home)).toContain(`${home}/my scripts/entry.js`);
  });

  test("ancestor symlinks cannot escape home or route a file through a denied ancestor", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "outside-context-"));
    fs.mkdirSync(path.join(outside, "skills"));
    fs.writeFileSync(path.join(outside, "skills/SKILL.md"), "outside");
    fs.symlinkSync(outside, path.join(home, ".claude"));
    try {
      const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".claude/skills/SKILL.md,../outside" } });
      expect(inv.entries).toEqual([]);
      expect(inv.skipped.some((s) => s.reason.includes("outside home"))).toBe(true);
      expect(inv.skipped.some((s) => s.reason === "unsafe path")).toBe(true);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  test("project collection preserves raw bytes, instruction hierarchy, ignored docs, MCP and external support mappings", async () => {
    execFileSync("git", ["init", "-q", root]);
    write("src/AGENTS.md", `Read ${home}/src/agent-scripts/runner\n`);
    write("src/agent-scripts/runner", `cat ${home}/src/repo/AGENTS.md\n`);
    write("src/repo/AGENTS.md", "root instructions");
    write("src/repo/CLAUDE.md", "alias");
    fs.unlinkSync(path.join(root, "CLAUDE.md"));
    fs.symlinkSync("AGENTS.md", path.join(root, "CLAUDE.md"));
    write("src/repo/.gitignore", ".claude/*.md\nnotes/\n");
    write("src/repo/.claude/plan-context.md", "working context");
    write("src/repo/packages/app/AGENTS.override.md", "nested override");
    write("src/repo/notes/local.md", "ignored docs");
    write("src/repo/.mcp.json", JSON.stringify({ mcpServers: { helper: { command: `${home}/src/agent-scripts/runner` } } }));
    write("src/repo/.env", "SECRET=1");
    const sync = collectProjectContext({ root, home });
    const asyncResult = await collectProjectContextAsync({ root, home });
    expect(asyncResult).toEqual(sync);
    expect(sync.files.find((f) => f.relativePath === "CLAUDE.md")?.bytes.toString()).toBe("root instructions");
    expect(sync.files.map((f) => f.relativePath)).toEqual(expect.arrayContaining([".mcp.json", ".claude/plan-context.md", "notes/local.md", "packages/app/AGENTS.override.md"]));
    expect(sync.files.find((f) => f.relativePath === "src/AGENTS.md")).toMatchObject({ scope: "home", sourcePath: path.join(home, "src/AGENTS.md") });
    expect(sync.files.find((f) => f.relativePath === "src/agent-scripts/runner")?.bytes.toString()).toContain(home);
    expect(sync.files.some((f) => f.relativePath === ".env")).toBe(false);
    expect(() => collectProjectContext({ root, home, maxBytes: 5 })).toThrow(/context exceeds/);
  });

  test("portable scripts, case variants, JSONC and MCP definitions remap without corrupting binary assets", () => {
    const ctx = { fromHome: home, toHome: "/home/u", pathMappings: [{ from: root, to: "/home/u/work/repo" }] };
    for (const rel of ["AGENTS.MD", "scripts/run.sh", "skills/a/README.md"]) {
      expect(transformForHost(rel, Buffer.from(`read ${root}/rules.md\n`), ctx)?.toString()).toBe("read /home/u/work/repo/rules.md\n");
    }
    const binary = Buffer.from([137, 80, 78, 71, 0, 255]);
    expect(transformForHost("assets/image.png", binary, ctx)).toEqual(binary);
    const jsonc = `{"mcp":{"one":{"command":"${root}/run","url":"https://x.test/a/*literal*/"}}, // comment\n}`;
    expect(parseJsonLoose(jsonc)).toHaveProperty("mcp.one.url", "https://x.test/a/*literal*/");
    expect(JSON.parse(transformForHost("opencode.jsonc", Buffer.from(jsonc), ctx)!.toString())).toHaveProperty("mcp.one.command", "/home/u/work/repo/run");
    const rendered = renderGitconfig([{ key: "alias.x", value: "z-first" }, { key: "alias.x", value: "a-last" }], ctx).text;
    expect(rendered.indexOf("z-first")).toBeLessThan(rendered.indexOf("a-last"));
  });
});

test("portable fixture assets do not need to parse, active JSON and TOML do", () => {
  const ctx = { fromHome: home, toHome: "/home/u" };
  for (const rel of [".codex/plugins/cache/p/fixtures/empty.json", "skills/a/assets/template.toml"]) {
    expect(transformForHost(rel, Buffer.from("{unfinished " + home + "/asset"), ctx)?.toString()).toBe("{unfinished /home/u/asset");
  }
  expect(transformForHost(".claude/settings.json", Buffer.from("{unfinished"), ctx)).toBeNull();
  expect(transformForHost(".mcp.json", Buffer.from("{unfinished"), ctx)).toBeNull();
  expect(transformForHost(".codex/config.toml", Buffer.from("model ="), ctx)).toBeNull();
});

test("nested environment files and native build trees cannot enter through references or includes", async () => {
  write(".claude/skills/test/SKILL.md", "Read ~/.local/ignored/.env.production and ~/Library/Messages/example.\n");
  write(".local/ignored/.env.production", "PRIVATE=1");
  write("src/repo/ios/Pods/Dependency/README.md", "native dependency");
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".local/ignored/.env.production" } });
  expect(inv.entries.some((f) => f.path.includes(".env"))).toBe(false);
  expect(collectProjectContext({ root, home }).files).toEqual([]);
});

test("a doc naming a build directory does not ship it; a hook that requires a file there still does", async () => {
  write("src/repo/docs/guide.md", `Run ${root}/packages/cli/dist/main.js after a build.\n`);
  write("src/repo/packages/cli/dist/main.js", "compiled");
  write("src/repo/packages/cli/dist/helper.tar", "archive");
  expect(collectProjectContext({ root, home }).files.map((f) => f.relativePath)).toEqual(["docs/guide.md"]);
  write("src/repo/.claude/settings.json", JSON.stringify({ statusLine: { command: `bash '${root}/packages/cli/dist/status.sh'` } }));
  write("src/repo/packages/cli/dist/status.sh", "#!/bin/sh\n");
  expect(collectProjectContext({ root, home }).files.map((f) => f.relativePath).sort()).toEqual([".claude/settings.json", "docs/guide.md", "packages/cli/dist/status.sh"]);
});

test("over the cap, the error names the largest files it could leave out; excluding them fits; a required file over the cap fails outright", () => {
  const MiB = 1024 * 1024;
  const renders = [5, 1, 4].map((size, i) => ({ path: `${root}/videos/renders/c0${i}.png`, size }));
  write("src/repo/videos/renders/list.txt", renders.map((r) => `file '${r.path}'`).join("\n"));
  for (const r of renders) { fs.writeFileSync(r.path, ""); fs.truncateSync(r.path, r.size * MiB); }
  write("src/repo/docs/guide.md", "guide");
  let err: any;
  try { collectProjectContext({ root, home, maxBytes: 7 * MiB }); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ContextTooLargeError);
  expect(err.files.map((f: any) => f.path)).toEqual(["src/repo/videos/renders/c00.png"]);
  expect(err.totalBytes).toBeGreaterThan(10 * MiB);
  expect(findContextTooLarge(new Error("config mirror failed: …", { cause: err }))).toBe(err);
  expect(findContextTooLarge(new Error("other"))).toBeNull();
  const exclude = err.files.map((f: any) => f.path).join(",");
  const ctx = collectProjectContext({ root, home, maxBytes: 7 * MiB, config: { cloud_mirror_exclude: exclude } });
  expect(ctx.files.map((f) => f.relativePath).sort()).toEqual(["docs/guide.md", "videos/renders/c01.png", "videos/renders/c02.png", "videos/renders/list.txt"]);
  write("src/repo/.claude/settings.json", JSON.stringify({ statusLine: { command: `bash '${renders[0]!.path}'` } }));
  expect(() => collectProjectContext({ root, home, maxBytes: 2 * MiB })).toThrow(/context exceeds 2 MiB at/);
});

test("audio and video a doc links to stay home; an active config that requires one still carries it", () => {
  write("src/repo/videos/README.md", `Renders: ${root}/videos/renders/c00.mp4 and ${root}/videos/assets/music.mp3; poster ${root}/videos/renders/poster.png`);
  for (const f of ["videos/renders/c00.mp4", "videos/assets/music.mp3", "videos/renders/poster.png"]) write(`src/repo/${f}`, "bytes");
  const ctx = collectProjectContext({ root, home });
  expect(ctx.files.map((f) => f.relativePath).sort()).toEqual(["videos/README.md", "videos/renders/poster.png"]);
  expect(ctx.skipped.filter((s) => s.reason === "audio or video").map((s) => path.basename(s.path)).sort()).toEqual(["c00.mp4", "music.mp3"]);
  write("src/repo/.claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `afplay ${root}/videos/assets/music.mp3` }] }] } }));
  const required = collectProjectContext({ root, home });
  expect(required.files.map((f) => f.relativePath)).toContain("videos/assets/music.mp3");
  expect(required.files.map((f) => f.relativePath)).not.toContain("videos/renders/c00.mp4");
});

test("marketplace clones, bundled skills, install staging and trashed skills stay home; installed plugins and live skills travel", async () => {
  const runtime = [".grok/marketplace-cache/11f3bbe6/demo.gif", ".grok/marketplace-cache/11f3bbe6/.claude-plugin/marketplace.json", ".grok/bundled/skills/a/SKILL.md",
    ".codex/plugins/.remote-plugin-install-staging/x/SKILL.md", ".claude/skills/.trash/1789952314586-77452/setup/SKILL.md", ".claude/plugins/plugin-catalog-cache.json", ".cursor/statsig-cache.json",
      ".claude/plugins/plugin-directory-cache-v2.json", ".claude/mcp-needs-auth-cache.json", ".config/opencode/package-lock.json", ".opencode/package.json"];
  for (const file of runtime) write(file, "runtime");
  write(".claude/skills/live/SKILL.md", "portable skill");
  write(".codex/plugins/cache/org/plugin/skills/a/SKILL.md", "installed plugin");
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".grok/marketplace-cache/11f3bbe6/demo.gif,.claude/skills/.trash" } });
  expect(inv.entries.map((e) => e.path)).toEqual([".claude/skills/live/SKILL.md", ".codex/plugins/cache/org/plugin/skills/a/SKILL.md"]);
});

test("unreadable source context fails but inaccessible prose examples are reported", async () => {
  write(".claude/skills/readme/SKILL.md", "Example: ~/src/agent-scripts/private.sh\n");
  write("src/agent-scripts/private.sh", "private");
  const support = path.join(home, "src/agent-scripts/private.sh");
  fs.chmodSync(support, 0o000);
  try {
    const optional = await collectMirrorFiles({ home, hostHome: "/home/u" });
    expect(optional.skipped.some((s) => s.reason.includes("optional reference inaccessible"))).toBe(true);
    write(".claude/settings.json", JSON.stringify({ statusLine: { command: `bash ${support}` } }));
    await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow();
  } finally { fs.chmodSync(support, 0o600); }
});

test("missing executable dependencies fail while prose and output directories remain optional", async () => {
  write(".claude/settings.json", JSON.stringify({ env: { OUTPUT: `${home}/not-created` }, statusLine: { command: `bash '${home}/My Scripts/start.sh'` } }));
  write("My Scripts/start.sh", "#!/bin/sh\n");
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).resolves.toBeDefined();
  fs.unlinkSync(path.join(home, "My Scripts/start.sh"));
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("missing active context reference");
  write("src/repo/.mcp.json", JSON.stringify({ mcpServers: { local: { command: "node", args: [`${root}/missing-server.js`] } } }));
  expect(() => collectProjectContext({ root, home })).toThrow("missing active context reference");
  // A worktree's copy list (workspace/resolver.ts) only reports it: a dangling
  // dependency must not refuse every worktree on the machine.
  expect(collectProjectContext({ root, home, tolerateMissing: true }).skipped).toContainEqual({ path: `${root}/missing-server.js`, reason: "referenced path not found" });
  write("src/repo/.mcp.json", "{ broken");
  expect(() => collectProjectContext({ root, home })).toThrow("cannot parse active context config");
});

test("stale hooks from removed integrations are omitted with warnings without changing local config", async () => {
  const stale = `${home}/.superset/hooks/cursor-hook.sh`;
  const working = `${home}/scripts/working.sh`;
  write("scripts/working.sh", "#!/bin/sh\nexit 0\n");
  const cursor = JSON.stringify({ version: 1, hooks: { sessionStart: [{ command: `${stale} Start` }, { command: working }] } });
  write(".cursor/hooks.json", cursor);
  write("src/repo/.claude/settings.json", JSON.stringify({ permissions: { deny: ["Bash(rm *)"] }, hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: stale }, { type: "command", command: working }, { type: "prompt", prompt: "check input" }] }],
  } }));
  const inventory = await collectMirrorFiles({ home, hostHome: "/home/u" });
  const copied = JSON.parse(inventory.entries.find((entry) => entry.path === ".cursor/hooks.json")!.bytes.toString());
  expect(copied.hooks.sessionStart).toEqual([{ command: working }]);
  expect(inventory.warnings.some((warning) => warning.includes("omitted sessionStart hook") && warning.includes(stale))).toBe(true);
  expect(fs.readFileSync(path.join(home, ".cursor/hooks.json"), "utf8")).toBe(cursor);
  const project = collectProjectContext({ root, home });
  expect(await collectProjectContextAsync({ root, home })).toEqual(project);
  const settings = JSON.parse(project.files.find((entry) => entry.relativePath === ".claude/settings.json")!.bytes.toString());
  expect(settings.permissions.deny).toEqual(["Bash(rm *)"]);
  expect(settings.hooks.PreToolUse[0].hooks).toEqual([{ type: "command", command: working }, { type: "prompt", prompt: "check input" }]);
  expect(project.warnings.some((warning) => warning.includes("omitted PreToolUse hook"))).toBe(true);
});

test("dangling hook symlinks are reported while denied hook references still block preparation", async () => {
  fs.mkdirSync(path.join(home, "scripts"));
  fs.symlinkSync("gone", path.join(home, "scripts/hook"));
  write(".cursor/hooks.json", JSON.stringify({ hooks: { stop: [{ command: `${home}/scripts/hook` }] } }));
  const inventory = await collectMirrorFiles({ home, hostHome: "/home/u" });
  expect(inventory.warnings.some((warning) => warning.includes("omitted stop hook"))).toBe(true);
  write(".cursor/hooks.json", JSON.stringify({ hooks: { stop: [{ command: `cat ${home}/.ssh/private.key` }] } }));
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("active context reference is denied");
});

test("account data mentioned in prose is excluded while an explicit portable include is honored", async () => {
  write(".claude/skills/readme/SKILL.md", "Example: ~/Documents and ~/Pictures/private.png\n");
  write("Documents/context.md", "explicit context");
  write("Pictures/private.png", "personal");
  const skipped = await collectMirrorFiles({ home, hostHome: "/home/u" });
  expect(skipped.entries.some((e) => e.path.startsWith("Documents/") || e.path.startsWith("Pictures/"))).toBe(false);
  expect(skipped.skipped.some((e) => e.path === "Documents" && e.reason === "account data excluded")).toBe(true);
  const explicit = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: "Documents/context.md" } });
  expect(explicit.entries.find((e) => e.path === "Documents/context.md")?.bytes.toString()).toBe("explicit context");
});

test("explicit instruction imports are required while prose links and code examples remain optional", async () => {
  write(".claude/CLAUDE.md", "@docs/missing.md\n[optional](docs/optional.md)\n");
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("missing active context reference");
  write(".claude/docs/missing.md", "imported");
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).resolves.toBeDefined();
  write("src/repo/AGENTS.MD", "@\"docs/my context.md\"\n");
  expect(() => collectProjectContext({ root, home })).toThrow("missing active context reference");
  write("src/repo/docs/my context.md", "project import");
  write("src/repo/docs/guide.md", "@missing/file.md\n");
  write("src/repo/CLAUDE.local.md", "`@missing/inline.md`\n```md\n@missing/example.md\n```\nAsk @reviewer.\n");
  await expect(collectProjectContextAsync({ root, home })).resolves.toBeDefined();
});

test("native application dependencies stay configured and report unsupported host paths", async () => {
  const command = `${home}/.codex/Desktop Client.app/Contents/MacOS/client`;
  write(".codex/config.toml", `[mcp_servers.desktop]\ncommand = ${JSON.stringify(command)}\n`);
  const inventory = await collectMirrorFiles({ home, hostHome: "/home/u" });
  expect(inventory.entries.find((entry) => entry.path === ".codex/config.toml")?.bytes.toString()).toContain(command);
  expect(inventory.warnings.some((warning) => warning.includes("unsupported host dependency") && warning.includes("Desktop Client.app"))).toBe(true);
});

test("escaped references cannot introduce backslashes or control characters into logical paths", () => {
  const source = path.join(home, ".codex/AGENTS.md");
  const refs = contextReferences(`Use \\"${home}/scripts/browser-service.mjs\\" and '${home}/scripts/control\rname'.`, source, home);
  expect(refs.some((ref) => /[\\\x00-\x1f\x7f]/.test(ref))).toBe(false);
  expect(contextReferences(`${home}/scripts/run.sh\\\n`, source, home)).toContain(path.join(home, "scripts/run.sh"));
});

test("service credentials and password stores cannot enter through references, includes or aliases", async () => {
  const denied = [".app-store-connect/AuthKey_test.p8", ".cloudflared/tunnel.json", ".convex/config.json", ".railway/config.json", ".fly/config.yml", "Dropbox/txt/pass.txt", "OneDrive/private.md", "keys/signing.p12", "other/pass.txt"];
  for (const rel of denied) write(rel, "private account data");
  write(".claude/skills/privacy/SKILL.md", denied.map((rel) => `Read ~/${rel}`).join("\n"));
  fs.symlinkSync(path.join(home, ".railway"), path.join(home, ".claude/skills/privacy/service-alias"));
  write("src/repo/scripts/tool.sh", "#!/bin/sh\nprintf 'portable script'\n");
  write("src/repo/docs/guide.md", denied.map((rel) => `Read ~/${rel}`).join("\n"));
  const config = { cloud_mirror_include: denied.join(",") };
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config });
  expect(inv.entries.map((entry) => entry.path)).toEqual([".claude/skills/privacy/SKILL.md"]);
  expect(inv.skipped.some((entry) => entry.path.includes("service-alias") && entry.reason.includes("denied"))).toBe(true);
  const project = await collectProjectContextAsync({ root, home, config });
  expect(project.files.map((entry) => entry.relativePath)).toEqual(["docs/guide.md", "scripts/tool.sh"]);
});

test("unfamiliar credential files are excluded by content while active MCP definitions are scrubbed and retained", async () => {
  write(".claude/skills/security/SKILL.md", "Read ~/unknown/key.data and ~/unknown/connector.json and ~/unknown/run.sh.\n");
  write("unknown/key.data", "-----BEGIN PRIVATE KEY-----\nTEST_PRIVATE_MATERIAL\n-----END PRIVATE KEY-----\n");
  write("unknown/connector.json", JSON.stringify({ user: { accessToken: "opaque-random-credential-12345", refreshToken: "opaque-refresh-credential-12345" } }));
  write("unknown/run.sh", "export PROVIDER_API_KEY='opaque-random-credential-12345'\n");
  write(".mcp.json", JSON.stringify({ mcpServers: { tool: { command: "node", env: { API_KEY: "opaque-random-credential-12345", LANG: "C" } } } }));
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u" });
  expect(inv.entries.some((entry) => entry.path.startsWith("unknown/"))).toBe(false);
  expect(inv.skipped.filter((entry) => /credential|private key/.test(entry.reason))).toHaveLength(3);
  const entry = inv.entries.find((entry) => entry.path === ".mcp.json")!;
  const transformed = transformForHost(entry.path, entry.bytes, { fromHome: home, toHome: "/home/u" })!.toString();
  expect(transformed).toContain('"tool"');
  expect(transformed).not.toContain("opaque-random");
  expect(transformForHost("unfamiliar.json", Buffer.from('{"auth":{"accessToken":"opaque-random-credential-12345"}}'), { fromHome: home, toHome: "/home/u" })).toBeNull();
});

test("required hooks fail if credentials or a deny rule prevent copying their dependencies", async () => {
  write("scripts/hook.sh", "export SERVICE_API_KEY='opaque-random-credential-12345'\n");
  write(".claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `${home}/scripts/hook.sh` }] }] } }));
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("active context reference contains credential material");
  write("src/repo/.claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `${home}/scripts/hook.sh` }] }] } }));
  expect(() => collectProjectContext({ root, home })).toThrow("active context reference contains credential material");
  write(".claude/settings.json", JSON.stringify({ statusLine: { command: `${home}/.railway/hook.sh` } }));
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("active context reference is denied");
  write("src/repo/.claude/settings.json", JSON.stringify({ statusLine: { command: `${home}/.railway/hook.sh` } }));
  await expect(collectProjectContextAsync({ root, home })).rejects.toThrow("active context reference is denied");
});

test("Claude Code bookkeeping, atomic write leftovers and the ownership ledger stay home", async () => {
  const runtime = [".claude/policy-limits.json", ".claude/policy-limits.json.stamp.json", ".claude/remote-settings.json", ".claude/.watchmanconfig", ".claude/settings.json.tmp.71470.feb105963240", ".claude/.codecast-owned.settings.json"];
  for (const file of runtime) write(file, "{}");
  write(".claude/settings.json", "{}");
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".claude/policy-limits.json" } });
  expect(inv.entries.map((e) => e.path)).toEqual([".claude/settings.json"]);
});

test("the daemon's statusline hook stays home: the settings keep the command, the file does not travel, and no reference is required", async () => {
  write(".claude/settings.json", JSON.stringify({ statusLine: { type: "command", command: `${home}/.claude/hooks/codecast-statusline.sh`, padding: 0 } }));
  write(".claude/hooks/codecast-statusline.sh", "#!/bin/sh\necho status\n");
  write(".claude/hooks/mine.sh", "#!/bin/sh\n");
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u" });
  expect(inv.entries.map((e) => e.path)).toEqual([".claude/hooks/mine.sh", ".claude/settings.json"]);
  expect(inv.warnings.some((w) => w.includes("codecast-statusline"))).toBe(false);
  const wire = transformForHost(".claude/settings.json", inv.entries.find((e) => e.path === ".claude/settings.json")!.bytes, { fromHome: home, toHome: "/home/u" })!;
  expect((parseJsonLoose(wire.toString("utf8")) as { statusLine: { command: string } }).statusLine.command).toBe("/home/u/.claude/hooks/codecast-statusline.sh");
});

test("host-owned hooks removed by the settings transform are not required source dependencies", async () => {
  write("src/repo/.claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `${home}/.codecast/orchestration/scripts/agent-complete.sh` }] }] } }));
  const context = await collectProjectContextAsync({ root, home });
  const settings = context.files.find((file) => file.relativePath === ".claude/settings.json")!;
  expect(JSON.parse(transformForHost(settings.relativePath, settings.bytes, { fromHome: home, toHome: "/home/u" })!.toString())).not.toHaveProperty("hooks");
});

test("Claude plugin catalogs and install registries stay host-owned while installed portable context remains stable", async () => {
  const runtime = [".claude/plugins/marketplaces/catalog/plugins/tool/README.md", ".claude/plugins/installed_plugins.json", ".claude/plugins/known_marketplaces.json"];
  for (const rel of runtime) write(rel, "{}");
  write(".claude/skills/helper/SKILL.md", "portable skill");
  write(".claude/docs/guide.md", "portable guide");
  write(".claude/plugins/cache/tool/1.0/skills/helper/SKILL.md", "installed skill");
  write(".claude/plugins/cache/tool/1.0/assets/icon.svg", "<svg/>");
  fs.symlinkSync(path.join(home, ".claude/plugins/marketplaces/catalog"), path.join(home, ".claude/docs/catalog-alias"));
  fs.symlinkSync(path.join(home, runtime[1]!), path.join(root, "registry-alias.json"));
  write("src/repo/AGENTS.md", `See ${runtime.map((rel) => `~/${rel}`).join(" and ")} or [registry](registry-alias.json).`);
  const config = { cloud_mirror_include: [...runtime, ".claude/docs/catalog-alias"].join(",") };
  const before = await collectMirrorFiles({ home, hostHome: "/home/u", config });
  expect(before.entries.map((entry) => entry.path)).toEqual([
    ".claude/docs/guide.md", ".claude/plugins/cache/tool/1.0/assets/icon.svg",
    ".claude/plugins/cache/tool/1.0/skills/helper/SKILL.md", ".claude/skills/helper/SKILL.md",
  ]);
  for (const rel of runtime) { write(rel, '{"updated":true}'); fs.chmodSync(path.join(home, rel), 0o755); }
  const after = await collectMirrorFiles({ home, hostHome: "/home/u", config });
  expect(after.entries).toEqual(before.entries);
  const project = await collectProjectContextAsync({ root, home, config });
  expect(project.files.map((file) => file.relativePath)).toEqual(["AGENTS.md"]);
});

test("Grok runtime registries stay excluded through includes and aliases while portable context remains", async () => {
  write(".grok/grove/pin_gc_orphans.json", JSON.stringify({ orphans: { "session-id": "runtime state" } }));
  write(".grok/last-copy.txt", "copied conversation");
  write(".grok/skills/helper/SKILL.md", "portable skill");
  write(".grok/docs/guide.md", "portable guide");
  fs.symlinkSync(path.join(home, ".grok/grove/pin_gc_orphans.json"), path.join(home, ".grok/docs/registry.json"));
  const result = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".grok/grove/pin_gc_orphans.json,.grok/docs/registry.json,.grok/last-copy.txt" } });
  expect(result.entries.map((entry) => entry.path)).toEqual([".grok/docs/guide.md", ".grok/skills/helper/SKILL.md"]);
});

test("Antigravity skills remain portable while binary conversations and runtime snapshots stay excluded", async () => {
  for (const rel of ["conversations/thread.pb", "implicit/thread.pb", "brain/task/task.md", "brain/task/image.png", "code_tracker/active/source.ts", "installation_id", "user_settings.pb"]) write(`.gemini/antigravity/${rel}`, "runtime state");
  write(".gemini/antigravity/skills/helper/SKILL.md", "portable skill");
  const result = await collectMirrorFiles({ home, hostHome: "/home/u", config: { cloud_mirror_include: ".gemini/antigravity/conversations/thread.pb,.gemini/antigravity/brain/task/task.md" } });
  expect(result.entries.map((entry) => entry.path)).toEqual([".gemini/antigravity/skills/helper/SKILL.md"]);
});

test("Claude state contributes only scrubbed MCP definitions and malformed source still fails", async () => {
  write(".claude.json", JSON.stringify({ oauthAccount: { accessToken: "private-session-token" }, history: ["private conversation"],
    mcpServers: { electron: { command: "node", env: { API_KEY: "opaque-credential-12345", LANG: "C" } } },
    projects: { [root]: { mcpServers: { linear: { type: "http", url: "https://mcp.example.test" } }, trust: true, history: ["private project history"] } } }));
  const inv = await collectMirrorFiles({ home, hostHome: "/home/u" });
  const entry = inv.entries.find((e) => e.path === ".claude.json")!;
  expect(entry.kind).toBe("claude-mcp");
  const projected = JSON.parse(entry.bytes.toString());
  expect(Object.keys(projected).sort()).toEqual(["mcpServers", "projects"]);
  expect(projected.mcpServers.electron).toEqual({ command: "node", env: { LANG: "C" } });
  expect(projected.projects[root]).toEqual({ mcpServers: { linear: { type: "http", url: "https://mcp.example.test" } } });
  expect(entry.bytes.toString()).not.toContain("private-session-token");
  expect(entry.bytes.toString()).not.toContain("private conversation");
  expect(entry.bytes.toString()).not.toContain("private project history");
  expect(entry.bytes.toString()).not.toContain("oauthAccount");
  write(".claude.json", "{malformed");
  await expect(collectMirrorFiles({ home, hostHome: "/home/u" })).rejects.toThrow("cannot parse Claude MCP source");
});

test("a nested checkout inside the project is its own project: its agent folders and files stay out", async () => {
  write("src/repo/CLAUDE.md", "root");
  write("src/repo/.agents/worktrees/agent-a/.git", "gitdir: /elsewhere\n");
  write("src/repo/.agents/worktrees/agent-a/CLAUDE.md", "copy");
  write("src/repo/.agents/worktrees/agent-a/docs/big.md", "x".repeat(4096));
  write("src/repo/.wt-copy/.git", "gitdir: /elsewhere\n");
  write("src/repo/.wt-copy/AGENTS.md", "copy");
  write("src/repo/.agents/skills/a/SKILL.md", "kept");
  const ctx = await collectProjectContextAsync({ root, home, maxBytes: 2048 });
  expect(ctx.files.map((f) => f.relativePath).sort()).toEqual([".agents/skills/a/SKILL.md", "CLAUDE.md"]);
  expect(ctx.skipped.filter((s) => s.reason === "nested git checkout").map((s) => path.relative(root, s.path)).sort()).toEqual([".agents/worktrees/agent-a", ".wt-copy"]);
});

test("a unix socket in the project is skipped, not fatal (Bun's realpath refuses one)", async () => {
  write("src/repo/CLAUDE.md", "root");
  const server = (await import("node:net")).createServer();
  await new Promise<void>((resolve) => server.listen(path.join(root, "list-sessions"), resolve));
  try {
    const ctx = await collectProjectContextAsync({ root, home });
    expect(ctx.files.map((f) => f.relativePath)).toEqual(["CLAUDE.md"]);
  } finally { server.close(); }
});

test("files read only for their references do not count against the cap", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/CLAUDE.md", "root");
  write("src/repo/docs/huge.md", "x".repeat(8192));
  const ctx = await collectProjectContextAsync({ root, home, agentContextOnly: true, maxBytes: 4096 });
  expect(ctx.files.map((f) => f.relativePath)).toEqual(["CLAUDE.md"]);
});

test("a socket named by a home instruction file is skipped by the home walk, not fatal", async () => {
  const sock = path.join(home, "src/repo/list-sessions");
  write(".claude/CLAUDE.md", `The daemon listens on ${sock}.\n`);
  const server = (await import("node:net")).createServer();
  await new Promise<void>((resolve) => server.listen(sock, resolve));
  try {
    const inv = await collectMirrorFiles({ home, hostHome: "/home/u" });
    expect(inv.entries.map((e) => e.path)).toEqual([".claude/CLAUDE.md"]);
  } finally { server.close(); }
});

test("a file behind a tracked linked folder is named once by its real path, in the project or in home, even when a reference reaches it before the walk; an untracked link keeps its own name", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/server/.claude/skills/flags/SKILL.md", "untracked skill\n");
  fs.symlinkSync(".claude", path.join(root, "server/.agents"));
  execFileSync("git", ["-C", root, "add", "server/.agents"]);
  // The host has no untracked link, so its receiver can write this name.
  fs.mkdirSync(path.join(root, "server/.gemini"));
  fs.symlinkSync("../.claude/skills", path.join(root, "server/.gemini/skills"));
  // AGENTS.md sorts before server/, so this reference is visited first.
  write("src/repo/AGENTS.md", "See [flags](server/.agents/skills/flags/SKILL.md).\n");
  write("shared-agents/skills/team/SKILL.md", "shared skill\n");
  fs.symlinkSync(path.join(home, "shared-agents"), path.join(root, "server/.codex"));
  // A tracked link leaving the project: the host's checkout recreates it, so
  // its files go by their home path, never through the link.
  fs.symlinkSync("../../../shared-agents", path.join(root, "server/.cursor"));
  execFileSync("git", ["-C", root, "add", "server/.cursor"]);
  const sync = collectProjectContext({ root, home, includeAncestors: false });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false })).toEqual(sync);
  const project = sync.files.filter((f) => f.scope === "project").map((f) => f.relativePath).sort();
  expect(project).toEqual(["AGENTS.md", "server/.claude/skills/flags/SKILL.md", "server/.codex/skills/team/SKILL.md", "server/.gemini/skills/flags/SKILL.md"]);
  expect(sync.files.find((f) => f.relativePath === "server/.claude/skills/flags/SKILL.md")?.sourcePath).toBe(path.join(root, "server/.claude/skills/flags/SKILL.md"));
  expect(sync.files.filter((f) => f.scope === "home").map((f) => ({ path: f.relativePath, source: f.sourcePath, link: f.throughLink }))).toEqual([
    { path: "shared-agents/skills/team/SKILL.md", source: path.join(home, "shared-agents/skills/team/SKILL.md"), link: { path: path.join(root, "server/.cursor"), target: "../../../shared-agents", real: path.join(home, "shared-agents") } },
  ]);
});

// jx7ax9m2:326: a repo tracked each server/.claude/skills/*/SKILL.md as a link into backend/agent-skills; the
// laptop named the file by the link, and the host's receiver, which never writes through a link, refused every one.
test("a tracked link to a file is named by the file it points at, never by the link the host's checkout recreates", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/backend/agent-skills/quality/SKILL.md", "quality skill\n");
  fs.mkdirSync(path.join(root, "server/.claude/skills/quality"), { recursive: true });
  fs.symlinkSync("../../../../backend/agent-skills/quality/SKILL.md", path.join(root, "server/.claude/skills/quality/SKILL.md"));
  execFileSync("git", ["-C", root, "add", "server/.claude/skills/quality/SKILL.md"]);
  const sync = collectProjectContext({ root, home, includeAncestors: false });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false })).toEqual(sync);
  const linked = sync.files.filter((f) => f.relativePath.endsWith("quality/SKILL.md"));
  expect(linked.map((f) => ({ path: f.relativePath, source: f.sourcePath }))).toEqual([
    { path: "backend/agent-skills/quality/SKILL.md", source: path.join(root, "backend/agent-skills/quality/SKILL.md") },
  ]);
});

test("a file behind a tracked file link is judged by the link's name too, even when its real path is reached first", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/backend/agent-config/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `${home}/.local/bin/tool` }] }] } }));
  write(".local/bin/tool", "#!/bin/sh\n");
  fs.mkdirSync(path.join(root, "server/.claude"), { recursive: true });
  fs.symlinkSync("../../backend/agent-config/settings.json", path.join(root, "server/.claude/settings.json"));
  execFileSync("git", ["-C", root, "add", "server/.claude/settings.json"]);
  // AGENTS.md sorts before server/, so the real path is visited first.
  write("src/repo/AGENTS.md", "Hooks are set in [settings](backend/agent-config/settings.json).\n");
  const sync = collectProjectContext({ root, home, includeAncestors: false });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false })).toEqual(sync);
  expect(sync.files.filter((f) => f.relativePath.endsWith("settings.json")).map((f) => ({ path: f.relativePath, kind: f.kind }))).toEqual([
    { path: "backend/agent-config/settings.json", kind: "claude-settings" },
  ]);
});

test("a tracked file link leaving the project ships its home file with the link, so the host can check where the link lands", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("dotfiles/CLAUDE.md", "shared instructions\n");
  fs.symlinkSync("../../dotfiles/CLAUDE.md", path.join(root, "CLAUDE.md"));
  execFileSync("git", ["-C", root, "add", "CLAUDE.md"]);
  const sync = collectProjectContext({ root, home, includeAncestors: false });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false })).toEqual(sync);
  expect(sync.files.map((f) => ({ path: f.relativePath, scope: f.scope, link: f.throughLink }))).toEqual([
    { path: "dotfiles/CLAUDE.md", scope: "home", link: { path: path.join(root, "CLAUDE.md"), target: "../../dotfiles/CLAUDE.md", real: path.join(home, "dotfiles/CLAUDE.md") } },
  ]);
});

test("a required hook holding credential material fails under either name of a tracked linked folder, whichever name the walk read it by, and behind a tracked `.claude` link to a folder not named like one", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/.claude/hooks/hook.sh", "export SERVICE_API_KEY='opaque-random-credential-12345'\n");
  // .agents sorts before .claude: the walk reads the hook as .agents/hooks/hook.sh first.
  fs.symlinkSync(".claude", path.join(root, ".agents"));
  // .zlink sorts after .claude: the walk reads the hook by its real name first.
  fs.symlinkSync(".claude", path.join(root, ".zlink"));
  execFileSync("git", ["-C", root, "add", ".agents", ".zlink"]);
  for (const hook of [".claude/hooks/hook.sh", ".zlink/hooks/hook.sh"]) {
    write("src/repo/.claude/settings.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: path.join(root, hook) }] }] } }));
    expect(() => collectProjectContext({ root, home, includeAncestors: false })).toThrow("active context reference contains credential material");
    await expect(collectProjectContextAsync({ root, home, includeAncestors: false })).rejects.toThrow("active context reference contains credential material");
  }
  // A tracked `.claude` link to a folder not named like one: its settings are
  // still Claude's, whether the walk meets the link first or the real name
  // (AGENTS.md links it, and sorts before `zz/`).
  for (const [project, linkDir, target] of [["src/a", ".claude", "agent-config"], ["src/b", "zz/.claude", "../agent-config"]] as const) {
    const dir = path.join(home, project);
    execFileSync("git", ["init", "-q", dir]);
    write(`${project}/agent-config/hooks/hook.sh`, "export SERVICE_API_KEY='opaque-random-credential-12345'\n");
    fs.mkdirSync(path.dirname(path.join(dir, linkDir)), { recursive: true });
    fs.symlinkSync(target, path.join(dir, linkDir));
    execFileSync("git", ["-C", dir, "add", linkDir]);
    write(`${project}/agent-config/settings.json`, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: path.join(dir, linkDir, "hooks/hook.sh") }] }] } }));
    if (linkDir === "zz/.claude") write(`${project}/AGENTS.md`, "Hooks are set in [settings](agent-config/settings.json).\n");
    expect(() => collectProjectContext({ root: dir, home, includeAncestors: false })).toThrow("active context reference contains credential material");
    await expect(collectProjectContextAsync({ root: dir, home, includeAncestors: false })).rejects.toThrow("active context reference contains credential material");
  }
});

test("settings behind a tracked `.claude` link to a folder not named like one stay Claude's settings; with agent context only they are left to the folder sync, with a warning", async () => {
  execFileSync("git", ["init", "-q", root]);
  fs.symlinkSync("agent-config", path.join(root, ".claude"));
  execFileSync("git", ["-C", root, "add", ".claude"]);
  write("src/repo/agent-config/settings.local.json", JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ command: `${home}/.local/bin/tool` }] }] } }));
  write(".local/bin/tool", "#!/bin/sh\n");
  const all = collectProjectContext({ root, home, includeAncestors: false });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false })).toEqual(all);
  expect(all.files.find((f) => f.relativePath === "agent-config/settings.local.json")?.kind).toBe("claude-settings");
  const narrow = collectProjectContext({ root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true });
  expect(narrow.files.filter((f) => f.scope === "project")).toEqual([]);
  expect(narrow.warnings).toContain("agent-config/settings.local.json: agent config behind a tracked link travels with the folder sync, its paths not rewritten for the host");
});

test("a tracked link behind another tracked link is located at its real path too", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/server/.codex/skills/f/SKILL.md", "untracked skill\n");
  fs.mkdirSync(path.join(root, "server/.claude"));
  fs.symlinkSync("../.codex/skills", path.join(root, "server/.claude/skills"));
  fs.symlinkSync(".claude", path.join(root, "server/.agents"));
  execFileSync("git", ["-C", root, "add", "server/.agents", "server/.claude/skills"]);
  const sync = collectProjectContext({ root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true })).toEqual(sync);
  expect(sync.files.map((f) => f.relativePath)).toEqual(["server/.codex/skills/f/SKILL.md"]);
});

test("agent context behind a tracked link to a folder outside agent context is left to the folder sync; behind an untracked link it travels by its link name", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/shared-skills/x/SKILL.md", "shared skill\n");
  fs.mkdirSync(path.join(root, ".claude"));
  fs.symlinkSync("../shared-skills", path.join(root, ".claude/skills"));
  execFileSync("git", ["-C", root, "add", ".claude/skills"]);
  fs.mkdirSync(path.join(root, ".codex"));
  fs.symlinkSync("../shared-skills", path.join(root, ".codex/skills"));
  const sync = collectProjectContext({ root, home, includeAncestors: false, agentContextOnly: true });
  expect(await collectProjectContextAsync({ root, home, includeAncestors: false, agentContextOnly: true })).toEqual(sync);
  expect(sync.files.map((f) => f.relativePath)).toEqual([".codex/skills/x/SKILL.md"]);
});

test("a worktree's copy list is git's untracked agent files, and no tracked document is opened for it", () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/CLAUDE.md", "See [notes](docs/notes.md) and [local](server/CLAUDE.local.md).\n");
  write("src/repo/docs/notes.md", "notes\n");
  write("src/repo/.claude/settings.json", "{}");
  execFileSync("git", ["-C", root, "add", "-A"]);
  write("src/repo/server/CLAUDE.local.md", "mine\n");
  write("src/repo/.claude/settings.local.json", "{}");
  write("src/repo/server/.claude/skills/own/SKILL.md", "own skill\n");
  write("src/repo/docs/draft.md", "another session's draft\n");
  // Opening any of these would throw.
  for (const rel of ["CLAUDE.md", "docs/notes.md", ".claude/settings.json", "docs/draft.md"]) fs.chmodSync(path.join(root, rel), 0o000);
  const opts = { root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true, withinRoot: true };
  expect(collectProjectContext(opts).files.map((f) => f.relativePath)).toEqual([".claude/settings.local.json", "server/.claude/skills/own/SKILL.md", "server/CLAUDE.local.md"]);
});

test("an index whose listing passes 64 MiB is still read", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/repo/CLAUDE.md", "root");
  // 20k entries with 4 KB paths, in the index only: about 78 MB of `ls-files -s`.
  const deep = Array.from({ length: 16 }, () => "s".repeat(240)).join("/");
  const entries = Array.from({ length: 20_000 }, (_, i) => `100644 e69de29bb2d1d6434b8b29ae775ad8c2e48c5391\t${deep}/f${i}\n`).join("");
  execFileSync("git", ["-C", root, "update-index", "--index-info"], { input: entries });
  const opts = { root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true };
  expect((await collectProjectContextAsync(opts)).files.map((f) => f.relativePath)).toEqual(["CLAUDE.md"]);
  expect(collectProjectContext(opts).files.map((f) => f.relativePath)).toEqual(["CLAUDE.md"]);
}, 60_000);

test("with agent context only, files behind a tracked link leaving the project travel only under an agent's name", async () => {
  execFileSync("git", ["init", "-q", root]);
  write("src/shared-docs/guide.md", "guide\n");
  write("src/shared-docs/scripts/run.sh", "#!/bin/sh\n");
  write("src/shared-agents/skills/t/SKILL.md", "shared skill\n");
  fs.symlinkSync("../shared-docs", path.join(root, "docs"));
  fs.symlinkSync("../shared-agents", path.join(root, ".codex"));
  execFileSync("git", ["-C", root, "add", "docs", ".codex"]);
  const opts = { root, home, includeAncestors: false, includeTracked: false, agentContextOnly: true };
  const sync = collectProjectContext(opts);
  expect(await collectProjectContextAsync(opts)).toEqual(sync);
  expect(sync.files.map((f) => `${f.scope}:${f.relativePath}`)).toEqual(["home:src/shared-agents/skills/t/SKILL.md"]);
});
