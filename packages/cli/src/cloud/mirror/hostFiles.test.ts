/** A push copies what it replaces or deletes on a host first, and a file named like a key never travels unless the person listed it. */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isKeyFileName, isKeyPath } from "../../secretPatterns";
import { AGENT_CONTEXT_ROOTS } from "./discovery";
import { apply, home, read, useHostHome, write } from "./apply.testkit";
import { buildMirrorBundle, parseMirrorBundle, sha256, type BundleInput } from "./bundle";
import { buildHomeMirror } from "./push";
import { applyEnvironment, type ApplyDeps } from "../env/apply";
import { readLaptopEnvironment } from "../env/inventory";
import { ParityLedger } from "../env/parity";

useHostHome();

const file = (path: string, text: string, extra: Partial<BundleInput> = {}): BundleInput => ({ path, kind: "verbatim", mode: "0600", bytes: Buffer.from(text), ...extra });
const send = async (entries: BundleInput[], extra: object = {}) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
  source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
  target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: [], ...extra,
}).bytes));
const copyOf = (rel: string, text: string) => `.codecast/mirror-kept/${rel}.${sha256(Buffer.from(text)).slice(0, 12)}`;
const SKILL = ".claude/skills/s/SKILL.md";
const KEY = ".config/posthog/key";

test("a file of the host's own is kept beside the laptop's, named in the result, and stays when the laptop drops the file", async () => {
  write(SKILL, "host's own\n");
  write(".local/bin/run", "#!/bin/sh\necho host\n"); fs.chmodSync(path.join(home, ".local/bin/run"), 0o755);
  const first = await send([file(SKILL, "laptop\n"), file(".local/bin/run", "#!/bin/sh\necho laptop\n", { mode: "0700" })]);
  const copies = [copyOf(SKILL, "host's own\n"), copyOf(".local/bin/run", "#!/bin/sh\necho host\n")];
  expect(first.copied).toEqual([{ path: SKILL, copy: copies[0]! }, { path: ".local/bin/run", copy: copies[1]! }]);
  expect([read(SKILL), read(copies[0]!), read(copies[1]!)]).toEqual(["laptop\n", "host's own\n", "#!/bin/sh\necho host\n"]);
  expect(copies.map((c) => fs.statSync(path.join(home, c)).mode & 0o777)).toEqual([0o600, 0o700]);
  // From here on the file is the mirror's: an update keeps nothing, and a prune leaves the copy.
  expect((await send([file(SKILL, "laptop, newer\n"), file(".local/bin/run", "#!/bin/sh\necho newer\n", { mode: "0700" })])).copied).toBeUndefined();
  await send([]);
  expect([fs.existsSync(path.join(home, SKILL)), read(copies[0]!)]).toEqual([false, "host's own\n"]);
  // Written again on the host, then sent again: that is the host's own once more.
  write(SKILL, "host, second time\n");
  expect((await send([file(SKILL, "laptop\n")])).copied).toEqual([{ path: SKILL, copy: copyOf(SKILL, "host, second time\n") }]);
});

test("the host's instructions are kept too, but not a file with only codecast's sections, the same bytes, or a version the laptop took in", async () => {
  write(".claude/CLAUDE.md", "host rules\n"); write(".codex/AGENTS.md", "\n"); write(".claude/a.md", "same\n"); write(".claude/m.md", "taken in\n");
  const r = await send([
    file(".claude/CLAUDE.md", "laptop rules\n", { kind: "claude-md" }), file(".codex/AGENTS.md", "laptop\n", { kind: "agents-md" }), file(".claude/a.md", "same\n"), file(".claude/m.md", "merged\ntaken in\n"),
  ], { reconciled: [{ path: ".claude/m.md", sha: sha256(Buffer.from("taken in\n")) }] });
  expect(r.copied).toEqual([{ path: ".claude/CLAUDE.md", copy: copyOf(".claude/CLAUDE.md", "host rules\n") }]);
  expect([read(".claude/CLAUDE.md"), read(".claude/m.md")]).toEqual(["laptop rules\n", "merged\ntaken in\n"]);
});

test("in a home that is a checkout, an untracked file is kept beside and a committed one, which git has, is not", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", home, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  write(".claude/c.md", "committed\n"); write(".claude/u.md", "untracked\n");
  git("init", "-q"); git("add", ".claude/c.md"); git("commit", "-qm", "dotfiles");
  const r = await send([file(".claude/c.md", "laptop\n"), file(".claude/u.md", "laptop\n")]);
  expect(r.copied).toEqual([{ path: ".claude/u.md", copy: copyOf(".claude/u.md", "untracked\n") }]);
  expect([read(".claude/c.md"), read(".claude/u.md")]).toEqual(["laptop\n", "laptop\n"]);
});

test("when the copy cannot be written, the host's file is not replaced", async () => {
  write(SKILL, "host's own\n");
  fs.mkdirSync(path.join(home, copyOf(SKILL, "host's own\n")), { recursive: true });
  const r = await send([file(SKILL, "laptop\n")]);
  expect(r.errors.map((e) => e.path)).toEqual([SKILL]);
  expect(read(SKILL)).toBe("host's own\n");
});

test("a first merge that changes or drops a setting of the host's keeps the old file; one that only adds does not", async () => {
  const settings = JSON.stringify({ permissions: { allow: ["Bash(hostonly)"] }, outputStyle: "host" });
  const toml = 'approval_policy = "never"\n';
  write(".claude/settings.json", settings); write(".codex/config.toml", toml); write(".codex/hooks.json", "{}");
  const laptop = [
    file(".claude/settings.json", JSON.stringify({ permissions: { allow: ["Bash(laptop)"] }, outputStyle: "laptop" }), { kind: "claude-settings" }),
    file(".codex/config.toml", 'approval_policy = "on-request"\n', { kind: "codex-toml" }), file(".codex/hooks.json", '{"hooks":{}}', { kind: "codex-hooks" }),
  ];
  const r = await send(laptop);
  expect(r.copied).toEqual([[".claude/settings.json", settings], [".codex/config.toml", toml]].map(([p, text]) => ({ path: p!, copy: copyOf(p!, text!) })));
  expect(read(copyOf(".claude/settings.json", settings))).toBe(settings);
  expect(JSON.parse(read(".claude/settings.json")).outputStyle).toBe("laptop");
  expect((await send(laptop)).copied).toBeUndefined();
});

test("settings the mirror has written before are copied when a push replaces a value the host set since, and not for the laptop's own update", async () => {
  const PROJECT = "src/app/.claude/settings.local.json";
  const extra = { project_roots: ["src/app"] };
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  const json = (value: object) => JSON.stringify(value);
  const push = (x: number, added: object, toml: string, servers: object) => send([
    ...[".claude/settings.json", PROJECT].map((p) => file(p, json({ x, permissions: { allow: ["A"] }, ...added }), { kind: "claude-settings" })),
    file(".codex/config.toml", `x = ${x}\n${toml}`, { kind: "codex-toml" }), file(".claude.json", json({ mcpServers: { own: { command: "c", args: [`${x}`] }, ...servers }, projects: {} }), { kind: "claude-mcp" }),
  ], extra);
  const PATHS = [".claude/settings.json", PROJECT, ".codex/config.toml", ".claude.json"];
  await push(1, {}, "", {});
  // The laptop's own update, a value dropped or added among the host's own, copies nothing.
  const edit = (p: string, change: (v: any) => void) => { const v = JSON.parse(read(p)); change(v); write(p, json(v)); };
  for (const p of PATHS.slice(0, 2)) edit(p, (v) => { v.theme = "host"; });
  expect((await push(2, { language: "en" }, 'model_verbosity = "low"\n', { more: { command: "m" } })).copied).toBeUndefined();
  const plain = await push(3, {}, "", {});
  expect([plain.copied, plain.host_edited, JSON.parse(read(PROJECT)).theme]).toEqual([undefined, [], "host"]);

  for (const p of PATHS.slice(0, 2)) edit(p, (v) => { v.outputStyle = "host"; v.permissions.deny = ["HOST"]; });
  write(".codex/config.toml", `approval_policy = "never"\n${read(".codex/config.toml")}`);
  edit(".claude.json", (v) => { v.oauthAccount = { id: "PRIVATE" }; v.mcpServers.late = { command: "host" }; });
  const before = Object.fromEntries(PATHS.map((p) => [p, read(p)]));
  const laptop = () => push(3, { outputStyle: "laptop", permissions: { allow: ["A"], deny: ["LAP"] } }, 'approval_policy = "on-request"\n', { late: { command: "laptop" } });
  const r = await laptop();
  expect(r.copied?.map((c) => c.path).sort()).toEqual([...PATHS].sort());
  for (const { path: p, copy } of r.copied!) {
    if (p === ".claude.json") expect([JSON.parse(read(copy)).mcpServers.late, /PRIVATE/.test(read(copy))]).toEqual([{ command: "host" }, false]);
    else expect(read(copy)).toBe(before[p]!);
  }
  expect(JSON.parse(read(".claude/settings.json")).outputStyle).toBe("laptop");
  expect((await laptop()).copied).toBeUndefined();
});

test("of ~/.claude.json only the MCP servers are kept, never the sign-in beside them", async () => {
  const host = { oauthAccount: { id: "PRIVATE" }, mcpServers: { a: { command: "host" } } };
  write(".claude.json", JSON.stringify(host));
  const r = await send([file(".claude.json", JSON.stringify({ mcpServers: { a: { command: "laptop" } }, projects: {} }), { kind: "claude-mcp" })]);
  expect(r.copied?.map((s) => s.path)).toEqual([".claude.json"]);
  expect(JSON.parse(read(r.copied![0]!.copy))).toEqual({ mcpServers: { a: { command: "host" } }, projects: {} });
  expect(JSON.parse(read(".claude.json")).oauthAccount).toEqual({ id: "PRIVATE" });
});

test("a file the laptop dropped is copied to ~/.codecast before it is deleted, in a project's checkout too, and not deleted when the copy fails", async () => {
  const PROJECT = "src/app/.claude/skills/p/SKILL.md";
  const extra = { project_roots: ["src/app"] };
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  await send([file(SKILL, "s\n"), file(PROJECT, "p\n"), file(".claude/CLAUDE.md", "rules\n", { kind: "claude-md" })], extra);
  const r = await send([], extra);
  const copies = [[".claude/CLAUDE.md", "rules\n"], [SKILL, "s\n"], [PROJECT, "p\n"]].map(([rel, text]) => ({ path: rel!, copy: copyOf(rel!, text!) }));
  expect([...r.copied!].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(copies);
  expect(copies.map((c) => [fs.existsSync(path.join(home, c.path)), read(c.copy)])).toEqual([[false, "rules\n"], [false, "s\n"], [false, "p\n"]]);

  await send([file(SKILL, "t\n")]);
  fs.mkdirSync(path.join(home, copyOf(SKILL, "t\n")));
  const failed = await send([]);
  expect([failed.errors.map((e) => e.path), failed.pruned, read(SKILL)]).toEqual([[SKILL], [], "t\n"]);
});

test("a link to a file the same push deleted goes without a copy or an error", async () => {
  const [target, link] = ["src/app/.claude/a.md", "src/app/.claude/commands/z.md"];
  const extra = { project_roots: ["src/app"] };
  write(target, "same\n"); fs.chmodSync(path.join(home, target), 0o600);
  fs.mkdirSync(path.dirname(path.join(home, link)), { recursive: true });
  fs.symlinkSync("../a.md", path.join(home, link));
  expect((await send([file(target, "same\n"), file(link, "same\n")], extra)).errors).toEqual([]);
  const r = await send([], extra);
  expect([r.errors, [...r.pruned].sort(), r.copied]).toEqual([[], [target, link], [{ path: target, copy: copyOf(target, "same\n") }]]);
  expect(fs.lstatSync(path.join(home, link), { throwIfNoEntry: false })).toBeUndefined();
  expect((await send([], extra)).errors).toEqual([]);
});

test("a file is a key by its name alone", () => {
  for (const name of ["key", "keys", "token", "api-key", ".secrets", "secret.txt", "auth_token.txt", "gh.token", "get-token", "password", "credentials"]) expect([name, isKeyFileName(`any/where/${name}`)]).toEqual([name, true]);
  for (const name of ["secret/SKILL.md", "tokens.css", "keys/bindings.ts", "upload-key-sha256.txt", "key-press.mp3", "monkey", "keys.md", "keyboard"]) expect([name, isKeyFileName(name)]).toEqual([name, false]);
});

function laptopHome(onHost: string | string[] = "src/app", config: object = {}) {
  const laptop = fs.realpathSync(fs.mkdtempSync(path.join(home, "laptop-")));
  const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(laptop, rel)), { recursive: true }); fs.writeFileSync(path.join(laptop, rel), text); };
  const build = () => buildHomeMirror({ home: laptop, hostHome: home, config: { user_id: "u1", ...config } as never, deviceId: "laptop-1", castVersion: "1", projects: [onHost].flat().map((rel) => ({ sourceRoot: path.join(laptop, "src/app"), targetRoot: path.join(home, rel) }) as never) });
  return { laptop, put, build };
}

test("a key file stays behind however it is reached, everything around it travels, and the build names it once", async () => {
  const { laptop, put, build } = laptopHome("work/app");
  const keys = [KEY, ".config/publora/key", ".secrets", "src/app/conf/token", ".claude/skills/linked/ref.txt", ".claude/skills/secret/SKILL.md"];
  for (const rel of keys.slice(0, 4)) put(rel, 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n');
  put(".config/publora/key", "not-a-real-one\n"); // a project config that needs a file with a credential's text stops the push, whatever its name
  put(".zshrc", "source ~/.secrets\n"); put(".claude/CLAUDE.md", `The key is in ~/${KEY}, exports in ~/.secrets\n`);
  put(".claude/settings.json", JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: `post --key-file ~/${KEY}` }] }] } }));
  put(".claude.json", JSON.stringify({ mcpServers: { p: { command: "npx", args: ["p", "--key-file", `~/${KEY}`] } } }));
  put("src/app/.mcp.json", JSON.stringify({ mcpServers: { q: { command: "npx", args: ["q", "--key-file", "~/.config/publora/key"] } } }));
  put("src/app/CLAUDE.md", "The token is in ~/src/app/conf/token, exports in ~/.secrets\n");
  put(".claude/skills/secret/SKILL.md", "s\n"); put("shared/design-tokens/SKILL.md", "d\n"); put(".claude/skills/linked/SKILL.md", "l\n");
  fs.symlinkSync(path.join(laptop, "shared/design-tokens"), path.join(laptop, ".claude/skills/design-tokens"));
  fs.symlinkSync(path.join(laptop, KEY), path.join(laptop, ".claude/skills/linked/ref.txt"));
  const { header, summary } = await build();
  const sent = header.files.map((f) => f.path);
  for (const rel of [".zshrc", ".claude/CLAUDE.md", ".claude/settings.json", ".claude.json", "work/app/.mcp.json", "work/app/CLAUDE.md", ".claude/skills/design-tokens/SKILL.md", ".claude/skills/linked/SKILL.md"]) expect(sent).toContain(rel);
  const onHost = keys.map((k) => k.replace("src/app", "work/app"));
  expect(sent.filter((p) => onHost.includes(p) || keys.includes(p))).toEqual([]);
  expect([...summary.keysLeft].sort()).toEqual([...keys].sort());
  expect(summary.skipped.filter((s) => /named like a credential/.test(s.reason)).map((s) => s.path).sort()).toEqual([...keys].sort());
  // A host on an older cast deletes what a push stops carrying, unless the push says it is not managed.
  expect(header.unmanaged_roots).toEqual(expect.arrayContaining(onHost));
});

test("a key file travels when its exact path is in cloud_mirror_include, and not for its folder or a glob", async () => {
  for (const [include, travels] of [[`${KEY},~/.secrets`, true], [".config/posthog", false], [".config/posthog/*", false]] as const) {
    const { put, build } = laptopHome("src/app", { cloud_mirror_include: include });
    put(KEY, 'api_key = "8f14e45fceea167a5a36dedd4bea2543"\n'); put(".secrets", 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n'); put(".zshrc", "source ~/.secrets\n");
    put("src/app/CLAUDE.md", `See ~/${KEY}\n`);
    const { header, summary } = await build();
    const sent = header.files.map((f) => f.path);
    expect([include, sent.includes(KEY), sent.includes(".secrets"), summary.keysLeft.length]).toEqual([include, travels, travels, travels ? 0 : 2]);
  }
});

test("a key file an earlier push brought is never deleted, and the push says so", async () => {
  await send([file(SKILL, "s\n"), file(KEY, "brought before\n")]);
  const r = await send([file(SKILL, "s\n")], { managed_roots: [".claude", ".config"] });
  expect([r.pruned, r.kept?.map((k) => k.path), read(KEY)]).toEqual([[], [KEY], "brought before\n"]);
  expect((await send([file(SKILL, "s\n")])).kept).toBeUndefined();
});

test("a key left out for a while and then listed gets the laptop's new version, and never over the host's edit", async () => {
  const [TOKEN, LINK] = ["src/app/conf/token", "src/app/.claude/skills/l/ref.txt"]; // the link's own name is no key: the push names it
  const keys = [KEY, TOKEN, LINK];
  const extra = { project_roots: ["src/app"], managed_roots: [".claude", ".config", "src/app"] };
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  const all = (text: string) => [file(SKILL, "s\n"), ...keys.map((k) => file(k, text))];
  const without = () => send([file(SKILL, "s\n")], { ...extra, unmanaged_roots: keys });
  await send(all("v1\n"), extra);
  expect((await without()).kept?.map((k) => k.path).sort()).toEqual([...keys].sort());
  const quiet = await without();
  expect([quiet.kept, quiet.host_edited, quiet.errors]).toEqual([undefined, [], []]);
  const back = await send(all("v2\n"), extra);
  expect([back.host_edited, back.errors, back.copied, keys.map(read)]).toEqual([[], [], undefined, keys.map(() => "v2\n")]);

  await without();
  for (const k of keys) write(k, "host's\n");
  await without();
  const conflict = await send(all("v3\n"), extra);
  expect([[...conflict.host_edited].sort(), keys.map(read)]).toEqual([[...keys].sort(), keys.map(() => "host's\n")]);
});

test("a link to a key that was kept stays when the laptop no longer has the link, and a version listed after that arrives", async () => {
  const links = [".claude/skills/l/ref.txt", "src/app/.claude/skills/l/ref.txt"];
  const extra = { project_roots: ["src/app"], managed_roots: [".claude", "src/app"] };
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  const all = (text: string) => [file(SKILL, "s\n"), ...links.map((k) => file(k, text))];
  await send(all("v1\n"), extra);
  await send([file(SKILL, "s\n")], { ...extra, unmanaged_roots: links });
  for (let i = 0; i < 2; i++) {
    const r = await send([file(SKILL, "s\n")], extra);
    expect([r.pruned, r.kept, r.errors, links.map(read)]).toEqual([[], undefined, [], ["v1\n", "v1\n"]]);
  }
  const back = await send(all("v2\n"), extra);
  expect([back.host_edited, back.copied, links.map(read)]).toEqual([[], undefined, ["v2\n", "v2\n"]]);
  // A hold for a folder that was away is still released: what the laptop then drops goes.
  await send([file(SKILL, "s\n")], { ...extra, held_projects: ["src/app"] });
  expect((await send([file(SKILL, "s\n")], extra)).pruned).toEqual([links[1]!]);
});

test("a key left out that the host's checkout has committed meanwhile is git's, and a listed version replaces it", async () => {
  const TOKEN = "src/app/conf/token";
  const extra = { project_roots: ["src/app"], managed_roots: [".claude", "src/app"] };
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", path.join(home, "src/app"), "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  git("init", "-q");
  await send([file(TOKEN, "v1\n")], extra);
  write(TOKEN, "committed\n"); git("add", "."); git("commit", "-qm", "token");
  await send([file(SKILL, "s\n")], { ...extra, unmanaged_roots: [TOKEN] });
  const r = await send([file(TOKEN, "v2\n")], extra);
  expect([r.host_edited, r.errors, read(TOKEN)]).toEqual([[], [], "v2\n"]);
});

test("a key behind a link git tracks is named by a path that sends it, and arrives where the host's own link leads", async () => {
  const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  const LINKS = { file: ".claude/skills/l/ref.txt", folder: ".claude/skills/l/keys/token" };
  const checkout = (root: string, folder: boolean) => {
    fs.mkdirSync(path.join(root, ".claude/skills/l"), { recursive: true }); fs.mkdirSync(path.join(root, "conf"));
    fs.writeFileSync(path.join(root, ".claude/skills/l/SKILL.md"), "l\n"); fs.writeFileSync(path.join(root, ".gitignore"), "conf\n");
    if (folder) fs.symlinkSync("../../../conf", path.join(root, ".claude/skills/l/keys")); else fs.symlinkSync("../../../conf/token", path.join(root, LINKS.file));
    git(root, "init", "-q"); git(root, "add", "."); git(root, "commit", "-qm", "app");
  };
  for (const [i, [text, kind]] of (["plain\n", 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n'].flatMap((t) => (["file", "folder"] as const).map((k) => [t, k] as const))).entries()) {
    const at = `work/app${i}`;
    const setup = (config: object) => { const l = laptopHome(at, config); checkout(path.join(l.laptop, "src/app"), kind === "folder"); l.put("src/app/conf/token", text); return l; };
    checkout(path.join(home, at), kind === "folder");
    const { summary } = await setup({}).build();
    expect([i, summary.keysLeft]).toEqual([i, ["src/app/conf/token"]]);
    // The link's own path works as well: a person may know the key by that name.
    for (const listed of ["src/app/conf/token", `src/app/${LINKS[kind]}`]) {
      const { build } = setup({ cloud_mirror_include: listed });
      const built = await build();
      fs.rmSync(path.join(home, at, "conf/token"), { force: true });
      const r = await apply(await parseMirrorBundle(built.bytes));
      expect([i, listed, r.errors, r.host_edited, built.summary.keysLeft, read(`${at}/conf/token`)]).toEqual([i, listed, [], [], [], text]);
    }
  }
});

test("the host's own files in a registered project are copied too, except a version its git has", async () => {
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", path.join(home, "src/app"), "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  const own: Array<[string, string, string, BundleInput["kind"]]> = [
    ["src/app/.claude/settings.local.json", '{"outputStyle":"host"}', '{"outputStyle":"laptop"}', "claude-settings"], ["src/app/.codex/config.toml", 'model = "host"\n', 'model = "laptop"\n', "codex-toml"],
    ["src/app/AGENTS.md", "host agents\n", "laptop agents\n", "agents-md"], ["src/app/CLAUDE.local.md", "host local\n", "laptop local\n", "claude-md"],
  ];
  for (const [rel, text] of own) write(rel, text);
  write("src/app/CLAUDE.md", "committed\n");
  git("init", "-q"); git("add", "CLAUDE.md"); git("commit", "-qm", "app");
  const r = await send([...own.map(([rel, , laptop, kind]) => file(rel, laptop, { kind })), file("src/app/CLAUDE.md", "laptop\n", { kind: "claude-md" })], { project_roots: ["src/app"] });
  expect(r.copied).toEqual(own.map(([rel, text]) => ({ path: rel, copy: copyOf(rel, text) })));
  expect(own.map(([rel, text]) => read(copyOf(rel, text)))).toEqual(own.map(([, text]) => text));
  expect(git("status", "--porcelain").toString()).not.toContain("kept");
});

test("a memory the laptop read back but did not take whole is copied, new on the host or edited there", async () => {
  const [fresh, edited] = [".claude/projects/p/memory/deploy.md", ".claude/projects/p/memory/edited.md"];
  await send([file(edited, "first\n")]);
  write(fresh, "host's\n"); write(edited, "first, edited here\n");
  const reconciled = [[fresh, "host's\n"], [edited, "first, edited here\n"]].map(([p, text]) => ({ path: p!, sha: sha256(Buffer.from(text!)) }));
  const r = await send([file(fresh, "laptop's newer\n"), file(edited, "laptop's newer\n")], { reconciled });
  expect(r.copied).toEqual([{ path: fresh, copy: copyOf(fresh, "host's\n") }, { path: edited, copy: copyOf(edited, "first, edited here\n") }]);
  expect([read(fresh), read(edited)]).toEqual(["laptop's newer\n", "laptop's newer\n"]);
});

test("a tracked file put back to its commit, and a .gitconfig that held only the mirror's block, are copied first", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", home, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  write(".claude/c.md", "committed\n"); git("init", "-q"); git("add", ".claude/c.md"); git("commit", "-qm", "dotfiles");
  await send([file(".claude/c.md", "laptop only text\n"), file(".gitconfig", "[user]\n\tname = T\n", { kind: "gitconfig" })]);
  const block = read(".gitconfig");
  const r = await send([], { managed_roots: [".claude", ".gitconfig"] });
  expect([read(".claude/c.md"), fs.existsSync(path.join(home, ".gitconfig"))]).toEqual(["committed\n", false]);
  expect([read(copyOf(".claude/c.md", "laptop only text\n")), read(copyOf(".gitconfig", block))]).toEqual(["laptop only text\n", block]);
  expect(r.copied?.map((c) => c.path).sort()).toEqual([".claude/c.md", ".gitconfig"]);
});

test("a listed key inside a project goes to every checkout the host has of it, and nowhere else", async () => {
  const { put, build } = laptopHome(["work/app", "work/app/.codecast/worktrees/w"], { cloud_mirror_include: "~/src/app/conf/token" });
  put("src/app/CLAUDE.md", "See ~/src/app/conf/token\n");
  for (const text of ["plain\n", 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n']) {
    put("src/app/conf/token", text);
    const { header, summary } = await build();
    expect([header.files.map((f) => f.path).filter((p) => /token/.test(p)).sort(), summary.keysLeft]).toEqual([["work/app/.codecast/worktrees/w/conf/token", "work/app/conf/token"], []]);
  }
});

test("a project's link to a key is named, whatever the key's text", async () => {
  const { laptop, put, build } = laptopHome();
  put(KEY, 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n'); put("src/app/.claude/skills/l/SKILL.md", "l\n");
  fs.symlinkSync(path.join(laptop, KEY), path.join(laptop, "src/app/.claude/skills/l/ref.txt"));
  const { summary } = await build();
  expect(summary.keysLeft).toEqual(["src/app/.claude/skills/l/ref.txt"]);
});

test("a link to a key travels when the link's own path is listed", async () => {
  for (const rel of [".claude/skills/l/ref.txt", "src/app/.claude/skills/l/ref.txt"]) {
    for (const [config, travels] of [[{}, false], [{ cloud_mirror_include: rel }, true]] as const) {
      const { laptop, put, build } = laptopHome(["work/app", "work/w2"], config);
      put(KEY, 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n'); put(path.dirname(rel) + "/SKILL.md", "l\n");
      fs.symlinkSync(path.join(laptop, KEY), path.join(laptop, rel));
      const { header, summary } = await build();
      expect([rel, header.files.filter((f) => f.path.endsWith("ref.txt")).map((f) => f.path).sort(), summary.keysLeft]).toEqual([rel, travels ? [...new Set(["work/app", "work/w2"].map((at) => rel.replace("src/app", at)))] : [], travels ? [] : [rel]]);
    }
  }
});

test("the setup report says a key stays and how to send it, and ends without a failure on a host that has what the push sent", async () => {
  const IN_PROJECT = "src/app/conf/token";
  const checkouts = ["work/app", "work/w2"];
  for (const [key, text, include] of [[KEY, 'export API_KEY="8f14e45fceea167a5a36dedd4bea2543"\n', ""], [KEY, "plain\n", ""], [KEY, "plain\n", KEY], [IN_PROJECT, "plain\n", ""], [IN_PROJECT, "plain\n", IN_PROJECT]] as const) {
    const config = { cloud_mirror_include: include };
    const { laptop, put, build } = laptopHome(checkouts, config);
    const root = key.split("/")[0];
    put(key, text); put(".claude/CLAUDE.md", `The key is in ~/${key}\n`); put("src/app/CLAUDE.md", "app\n");
    const ledger = new ParityLedger();
    const plan = await readLaptopEnvironment(ledger, {
      home: laptop, now: Date.now(), days: 14, config: config as never, dryRun: true, footprint: () => ({ root: "", areas: [], services: [], tools: [] }),
      required: () => ({ node: { minMajor: 22, install: "", source: "laptop" }, clients: {}, tools: [], unsupported: [], mcp: [], cli: {} }) as never,
      loginShellEnv: () => [], listening: () => [], exePath: () => "", containers: () => [], folderBytes: () => 0,
    });
    const about = () => ledger.all().filter((i) => i.area === "config" && i.name.startsWith(`~/${root}`)).map((i) => [i.name, i.status, /cloud_mirror_include/.test(i.fix ?? "")]);
    if (!include) expect(about()).toEqual([[`~/${key}`, "skipped", true]]);
    const onHost = new Set((await build()).header.files.map((f) => f.path));
    const places = key === KEY ? [KEY] : checkouts.map((at) => `${at}/conf/token`);
    expect([key, places.map((p) => onHost.has(p))]).toEqual([key, places.map(() => !!include)]);
    await applyEnvironment(ledger, { ...plan, loginPaths: {} }, {
      projects: () => checkouts.map((at) => ({ host: "", sourceRoot: path.join(laptop, "src/app"), targetRoot: path.join(home, at) })),
      host: { address: "203.0.113.9", user: "u", keyPath: "/k", remoteBaseDir: home, homeDir: home }, cloudId: "i-test", home: laptop, log: () => {}, exists: () => true,
      readyHome: async () => ({ mirror: "mirrored", tools: { ok: [], installed: [], unsupported: [], missing: [] } }), projectContext: async () => {}, reconnect: async () => {}, pushMirror: async () => {},
      hostSetup: () => ({ ok: true, line: "" }), aptInstall: () => ({ ok: true }), hasCommands: () => new Set<string>(),
      probe: ({ files }: { files: string[] }) => ({ missing: new Set(files.filter((f) => !onHost.has(f))), env: new Set<string>() }),
    } as unknown as ApplyDeps);
    expect(ledger.all().filter((i) => i.area === "config" && i.status === "failed")).toEqual([]);
    expect([include, about().map((i) => i[1])]).toEqual([include, [include ? "carried" : "skipped"]]);
  }
});

test("a key already gone from the host is not said to be kept", async () => {
  await send([file(KEY, "k\n")]);
  fs.rmSync(path.join(home, KEY));
  expect((await send([], { managed_roots: [".config"] })).kept).toBeUndefined();
});

test("a file in a folder named for secrets is a key whatever its own name, wherever the folder lies", () => {
  for (const rel of [
    ".secrets/prod.json", "secrets/a/b.txt", ".credentials/x", ".config/x/.secrets/a", ".config/tokens/gh", ".local/share/x/credentials/a.json", ".config/x/keys/id",
    ...AGENT_CONTEXT_ROOTS.flatMap((root) => ["", "skills/", "skills/deploy/", "commands/", "agents/", "rules/", "prompts/", "hooks/"].flatMap((dir) => [`${root}/${dir}secrets/prod.json`, `src/app/${root}/${dir}credentials/a.md`])),
    ".config/agents/skills/secrets/SKILL.md", ".config/x/hooks/credentials/prod.json", "src/app/src/keys/bindings.ts", "src/app/docs/tokens/colors.md",
  ]) expect([rel, isKeyPath(rel)]).toEqual([rel, true]);
  for (const rel of [".config/secrets.d/a", ".config/fish/config.fish", ".claude/skills/design-tokens/SKILL.md", ".claude/skills/secret-santa/SKILL.md", "src/app/src/keyboard/a.ts"]) expect([rel, isKeyPath(rel)]).toEqual([rel, false]);
});

test("files in a secrets folder stay behind however they are reached, are named, and travel only by exact path", async () => {
  const [a, b, hook, skill] = [".config/foo/secrets/prod.json", ".secrets/env.sh", ".claude/hooks/credentials/prod.json", ".claude/skills/secrets/SKILL.md"];
  const cases = [["", []], [".config/foo/secrets", []], [".config/foo/secrets/*,.secrets/**", []], [a, [a]], [`~/${a},${b}`, [a, b]], [".claude/hooks,.claude/skills/**", []], [`${hook},${skill}`, [hook, skill]]] as const;
  for (const [include, travels] of cases) {
    const { laptop, put, build } = laptopHome("src/app", { cloud_mirror_include: include });
    put(a, '{"api_key":"8f14e45fceea167a5a36dedd4bea2543"}\n'); put(b, "export A=1\n"); put(".zshrc", `source ~/${b}\n`); put(hook, "{}\n"); put(skill, "s\n"); put(".claude/hooks/post.sh", "true\n");
    put(".claude/CLAUDE.md", `Settings are in ~/${a}\n`); put("src/app/CLAUDE.md", `Settings are in ~/${a}\n`);
    put(".config/kit/tokens/SKILL.md", "k\n"); fs.mkdirSync(path.join(laptop, ".agents/skills"), { recursive: true }); fs.symlinkSync(path.join(laptop, ".config/kit/tokens"), path.join(laptop, ".agents/skills/kit"));
    const { header, summary } = await build();
    const sent = header.files.map((f) => f.path);
    const kit = ".agents/skills/kit/SKILL.md";
    const stays = [a, b, hook, skill, kit].filter((rel) => !(travels as readonly string[]).includes(rel));
    expect([include, sent.filter((p) => [a, b, hook, skill, kit].includes(p)).sort()]).toEqual([include, [...travels].sort()]);
    expect([...summary.keysLeft].sort()).toEqual(stays.sort());
    expect(header.unmanaged_roots).toEqual(expect.arrayContaining(stays));
    expect(sent).toContain(".claude/hooks/post.sh");
  }
});

test("a file an earlier push brought into a secrets folder is never deleted", async () => {
  for (const rel of [".config/foo/secrets/prod.json", ".claude/hooks/credentials/prod.json"]) {
    await send([file(rel, "{}\n")]);
    const r = await send([], { managed_roots: [".config", ".claude"] });
    expect([r.pruned, r.kept?.map((k) => k.path), read(rel)]).toEqual([[], [rel], "{}\n"]);
  }
});
