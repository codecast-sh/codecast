/** A push copies what it replaces or deletes on a host first, and a file named like a key never travels unless the person listed it. */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isKeyFileName } from "../../secretPatterns";
import { apply, home, read, useHostHome, write } from "./apply.testkit";
import { buildMirrorBundle, parseMirrorBundle, sha256, type BundleInput } from "./bundle";
import { buildHomeMirror } from "./push";

useHostHome();

const file = (path: string, text: string, extra: Partial<BundleInput> = {}): BundleInput => ({ path, kind: "verbatim", mode: "0600", bytes: Buffer.from(text), ...extra });
const send = async (entries: BundleInput[], extra: object = {}) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
  source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
  target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: [], ...extra,
}).bytes));
const beside = (rel: string, text: string) => `${rel}.host-${sha256(Buffer.from(text)).slice(0, 12)}`;
const SKILL = ".claude/skills/s/SKILL.md";
const KEY = ".config/posthog/key";

test("a file of the host's own is kept beside the laptop's, named in the result, and stays when the laptop drops the file", async () => {
  write(SKILL, "host's own\n");
  write(".local/bin/run", "#!/bin/sh\necho host\n"); fs.chmodSync(path.join(home, ".local/bin/run"), 0o755);
  const first = await send([file(SKILL, "laptop\n"), file(".local/bin/run", "#!/bin/sh\necho laptop\n", { mode: "0700" })]);
  const copies = [beside(SKILL, "host's own\n"), beside(".local/bin/run", "#!/bin/sh\necho host\n")];
  expect(first.copied).toEqual([{ path: SKILL, copy: copies[0]! }, { path: ".local/bin/run", copy: copies[1]! }]);
  expect([read(SKILL), read(copies[0]!), read(copies[1]!)]).toEqual(["laptop\n", "host's own\n", "#!/bin/sh\necho host\n"]);
  expect(copies.map((c) => fs.statSync(path.join(home, c)).mode & 0o777)).toEqual([0o600, 0o700]);
  // From here on the file is the mirror's: an update keeps nothing, and a prune leaves the copy.
  expect((await send([file(SKILL, "laptop, newer\n"), file(".local/bin/run", "#!/bin/sh\necho newer\n", { mode: "0700" })])).copied).toBeUndefined();
  await send([]);
  expect([fs.existsSync(path.join(home, SKILL)), read(copies[0]!)]).toEqual([false, "host's own\n"]);
  // Written again on the host, then sent again: that is the host's own once more.
  write(SKILL, "host, second time\n");
  expect((await send([file(SKILL, "laptop\n")])).copied).toEqual([{ path: SKILL, copy: beside(SKILL, "host, second time\n") }]);
});

test("the host's instructions are kept too, but not a file with only codecast's sections, the same bytes, or a version the laptop took in", async () => {
  write(".claude/CLAUDE.md", "host rules\n"); write(".codex/AGENTS.md", "\n"); write(".claude/a.md", "same\n"); write(".claude/m.md", "taken in\n");
  const r = await send([
    file(".claude/CLAUDE.md", "laptop rules\n", { kind: "claude-md" }), file(".codex/AGENTS.md", "laptop\n", { kind: "agents-md" }), file(".claude/a.md", "same\n"), file(".claude/m.md", "merged\n"),
  ], { reconciled: [{ path: ".claude/m.md", sha: sha256(Buffer.from("taken in\n")) }] });
  expect(r.copied).toEqual([{ path: ".claude/CLAUDE.md", copy: beside(".claude/CLAUDE.md", "host rules\n") }]);
  expect([read(".claude/CLAUDE.md"), read(".claude/m.md")]).toEqual(["laptop rules\n", "merged\n"]);
});

test("in a home that is a checkout, an untracked file is kept beside and a committed one, which git has, is not", async () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", home, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { stdio: "pipe" });
  write(".claude/c.md", "committed\n"); write(".claude/u.md", "untracked\n");
  git("init", "-q"); git("add", ".claude/c.md"); git("commit", "-qm", "dotfiles");
  const r = await send([file(".claude/c.md", "laptop\n"), file(".claude/u.md", "laptop\n")]);
  expect(r.copied).toEqual([{ path: ".claude/u.md", copy: beside(".claude/u.md", "untracked\n") }]);
  expect([read(".claude/c.md"), read(".claude/u.md")]).toEqual(["laptop\n", "laptop\n"]);
});

test("when the copy cannot be written, the host's file is not replaced", async () => {
  write(SKILL, "host's own\n");
  fs.mkdirSync(path.join(home, beside(SKILL, "host's own\n")));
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
  expect(r.copied).toEqual([[".claude/settings.json", settings], [".codex/config.toml", toml]].map(([p, text]) => ({ path: p!, copy: beside(p!, text!) })));
  expect(read(beside(".claude/settings.json", settings))).toBe(settings);
  expect(JSON.parse(read(".claude/settings.json")).outputStyle).toBe("laptop");
  expect((await send(laptop)).copied).toBeUndefined();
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
  const kept = (rel: string, text: string) => `.codecast/mirror-kept/${beside(rel, text).replace(".host-", ".")}`;
  fs.mkdirSync(path.join(home, "src/app"), { recursive: true });
  await send([file(SKILL, "s\n"), file(PROJECT, "p\n"), file(".claude/CLAUDE.md", "rules\n", { kind: "claude-md" })], extra);
  const r = await send([], extra);
  const copies = [[".claude/CLAUDE.md", "rules\n"], [SKILL, "s\n"], [PROJECT, "p\n"]].map(([rel, text]) => ({ path: rel!, copy: kept(rel!, text!) }));
  expect([...r.copied!].sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual(copies);
  expect(copies.map((c) => [fs.existsSync(path.join(home, c.path)), read(c.copy)])).toEqual([[false, "rules\n"], [false, "s\n"], [false, "p\n"]]);

  await send([file(SKILL, "t\n")]);
  fs.mkdirSync(path.join(home, kept(SKILL, "t\n")));
  const failed = await send([]);
  expect([failed.errors.map((e) => e.path), failed.pruned, read(SKILL)]).toEqual([[SKILL], [], "t\n"]);
});

test("a file is a key by its name alone", () => {
  for (const name of ["key", "keys", "token", "api-key", ".secrets", "secret.txt", "auth_token.txt", "gh.token", "get-token", "password", "credentials"]) expect([name, isKeyFileName(`any/where/${name}`)]).toEqual([name, true]);
  for (const name of ["secret/SKILL.md", "tokens.css", "keys/bindings.ts", "upload-key-sha256.txt", "key-press.mp3", "monkey", "keys.md", "keyboard"]) expect([name, isKeyFileName(name)]).toEqual([name, false]);
});

function laptopHome(onHost = "src/app", config: object = {}) {
  const laptop = fs.realpathSync(fs.mkdtempSync(path.join(home, "laptop-")));
  const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(laptop, rel)), { recursive: true }); fs.writeFileSync(path.join(laptop, rel), text); };
  const build = () => buildHomeMirror({ home: laptop, hostHome: home, config: { user_id: "u1", ...config } as never, deviceId: "laptop-1", castVersion: "1", projects: [{ sourceRoot: path.join(laptop, "src/app"), targetRoot: path.join(home, onHost) } as never] });
  return { laptop, put, build };
}

test("a key file stays behind however it is reached, everything around it travels, and the build names it once", async () => {
  const { laptop, put, build } = laptopHome("work/app");
  const keys = [KEY, ".config/publora/key", ".secrets", "src/app/conf/token", ".claude/skills/linked/ref.txt"];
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
  for (const rel of [".zshrc", ".claude/CLAUDE.md", ".claude/settings.json", ".claude.json", "work/app/.mcp.json", "work/app/CLAUDE.md", ".claude/skills/secret/SKILL.md", ".claude/skills/design-tokens/SKILL.md", ".claude/skills/linked/SKILL.md"]) expect(sent).toContain(rel);
  const onHost = keys.map((k) => k.replace("src/app", "work/app"));
  expect(sent.filter((p) => onHost.includes(p) || keys.includes(p))).toEqual([]);
  expect([...summary.keysLeft].sort()).toEqual([...keys].sort());
  expect(summary.skipped.filter((s) => /named like a key/.test(s.reason)).map((s) => s.path).sort()).toEqual([...keys].sort());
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
