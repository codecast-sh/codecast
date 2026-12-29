/**
 * What the receiver does with a file in a git checkout that the laptop stops
 * sending. On 2026-12-24 a home file's mentions had carried 90 tracked files
 * into a host's ~/src/codecast, which was no registered project; when the
 * laptop stopped reading that home file, the host deleted all 90.
 */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { readStamp, MIRROR_STAMP_REL, type MirrorStamp } from "./apply";
import { apply, home, modeOf, read, useHostHome, write } from "./apply.testkit";
import { buildMirrorBundle, parseMirrorBundle, sha256, type BundleInput } from "./bundle";
import { buildHomeMirror } from "./push";

useHostHome();

const REPO = "src/app";
const file = (path: string, text: string, extra: Partial<BundleInput> = {}): BundleInput => ({ path, kind: "verbatim", mode: "0600", bytes: Buffer.from(text), ...extra });
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const at = (rel: string) => path.join(home, rel);

/** A checkout under the host's home, everything in `files` committed. */
function checkout(rel: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) write(`${rel}/${name}`, text);
  git(at("."), "init", "-q", at(rel));
  git(at(rel), "add", "-A");
  git(at(rel), "commit", "-qm", "initial");
}
/** A bundle as a laptop with no registered project sends it: every path it carries is a managed root. */
const send = async (...entries: BundleInput[]) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
  source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
  target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: [],
}).bytes));
const status = (rel = REPO) => git(at(rel), "status", "--porcelain");
const entry = (rel: string) => readStamp(home)!.files[rel];
function editStamp(change: (stamp: MirrorStamp) => void): void {
  const stamp = readStamp(home)!;
  change(stamp);
  write(MIRROR_STAMP_REL, JSON.stringify(stamp));
}

test("the 2026-12-24 loss: the laptop stops reading the home file that named them, and every tracked file it had carried goes back to HEAD", async () => {
  const laptop = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mirror-laptop-")));
  try {
    const names = Array.from({ length: 12 }, (_, i) => `packages/web/part${i}.ts`);
    checkout(REPO, Object.fromEntries(names.map((n) => [n, `committed ${n}\n`])));
    const put = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(laptop, rel)), { recursive: true }); fs.writeFileSync(path.join(laptop, rel), text); };
    for (const n of names) put(`${REPO}/${n}`, `unfinished ${n}\n`);
    put(".claude/skills/report/SKILL.md", names.map((n) => `- [${n}](file://${laptop}/${REPO}/${n})`).join("\n"));
    const push = async (exclude: string | null) => {
      const built = await buildHomeMirror({ config: { user_id: "u1", cloud_mirror_exclude: exclude } as any, home: laptop, hostHome: home, deviceId: "laptop-1", projects: [] });
      return apply(await parseMirrorBundle(built.bytes));
    };
    await push(null);
    for (const n of names) expect(read(`${REPO}/${n}`)).toBe(`unfinished ${n}\n`);
    const r = await push(".claude/skills/report");
    for (const n of names) expect(fs.existsSync(at(`${REPO}/${n}`))).toBe(true);
    for (const n of names) expect(read(`${REPO}/${n}`)).toBe(`committed ${n}\n`);
    expect(r.pruned).toEqual([".claude/skills/report/SKILL.md"]);
    expect(status()).toBe("");
  } finally { fs.rmSync(laptop, { recursive: true, force: true }); }
});

test("a tracked file no longer sent returns to HEAD's bytes and mode; an untracked one is pruned", async () => {
  checkout(REPO, { "a.ts": "committed\n", "run.sh": "#!/bin/sh\n" });
  fs.chmodSync(at(`${REPO}/run.sh`), 0o755);
  git(at(REPO), "commit", "-qam", "executable");
  const modes = [modeOf(`${REPO}/a.ts`), modeOf(`${REPO}/run.sh`)];
  await send(file(`${REPO}/a.ts`, "laptop\n"), file(`${REPO}/run.sh`, "#!/bin/sh\nlaptop\n", { mode: "0700" }), file(`${REPO}/notes.ts`, "laptop only\n"));
  expect(modeOf(`${REPO}/a.ts`)).toBe(0o600);
  const index = fs.readFileSync(at(`${REPO}/.git/index`));
  const r = await send();
  expect([read(`${REPO}/a.ts`), read(`${REPO}/run.sh`)]).toEqual(["committed\n", "#!/bin/sh\n"]);
  expect([modeOf(`${REPO}/a.ts`), modeOf(`${REPO}/run.sh`)]).toEqual(modes);
  expect(fs.existsSync(at(`${REPO}/notes.ts`))).toBe(false);
  expect(r.restored?.sort()).toEqual([`${REPO}/a.ts`, `${REPO}/run.sh`]);
  expect(r.pruned).toEqual([`${REPO}/notes.ts`]);
  expect([r.errors, r.host_edited, r.kept]).toEqual([[], [], undefined]);
  expect(entry(`${REPO}/a.ts`)).toBeUndefined();
  expect(fs.readFileSync(at(`${REPO}/.git/index`)).equals(index)).toBe(true);
  expect(status()).toBe("");
  expect(fs.readdirSync(at(REPO)).filter((n) => n.startsWith(".cast-mirror"))).toEqual([]);
});

test("a host edit survives, its executable bit included, and is still protected when the laptop sends the file again", async () => {
  checkout(REPO, { "a.ts": "committed\n", "b.ts": "committed\n" });
  await send(file(`${REPO}/a.ts`, "laptop\n"), file(`${REPO}/b.ts`, "laptop\n"));
  write(`${REPO}/a.ts`, "the host's work\n");
  fs.chmodSync(at(`${REPO}/b.ts`), 0o700);
  const r = await send();
  expect(read(`${REPO}/a.ts`)).toBe("the host's work\n");
  expect([read(`${REPO}/b.ts`), modeOf(`${REPO}/b.ts`)]).toEqual(["laptop\n", 0o700]);
  expect(r.host_edited.sort()).toEqual([`${REPO}/a.ts`, `${REPO}/b.ts`]);
  expect(r.errors).toEqual([]);
  await send(file(`${REPO}/a.ts`, "laptop again\n"));
  expect(read(`${REPO}/a.ts`)).toBe("the host's work\n");
});

test("a checkout that has moved on gets its own HEAD's version, and one that already has it is left alone", async () => {
  checkout(REPO, { "a.ts": "one\n", "b.ts": "one\n" });
  await send(file(`${REPO}/a.ts`, "laptop\n"), file(`${REPO}/b.ts`, "laptop\n"));
  // The host moves to a newer commit while a.ts still holds the laptop's bytes; b.ts was updated with it.
  const laptopA = fs.readFileSync(at(`${REPO}/a.ts`));
  write(`${REPO}/a.ts`, "two\n"); write(`${REPO}/b.ts`, "two\n");
  git(at(REPO), "commit", "-qam", "second");
  fs.writeFileSync(at(`${REPO}/a.ts`), laptopA);
  const r = await send();
  expect([read(`${REPO}/a.ts`), read(`${REPO}/b.ts`)]).toEqual(["two\n", "two\n"]);
  expect([r.restored, r.host_edited, r.errors]).toEqual([[`${REPO}/a.ts`], [], []]);
  expect(entry(`${REPO}/b.ts`)).toBeUndefined();
});

test("HEAD, the index, the checkout or one committed file unreadable: the files stay, are reported, and go back once git can read them", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  const damage: Array<[string, () => () => void]> = [
    ["HEAD", () => { const f = at(`${REPO}/.git/HEAD`), was = fs.readFileSync(f); fs.writeFileSync(f, `${"1".repeat(40)}\n`); return () => fs.writeFileSync(f, was); }],
    ["index", () => { const f = at(`${REPO}/.git/index`), was = fs.readFileSync(f); fs.writeFileSync(f, "broken"); return () => fs.writeFileSync(f, was); }],
    [".git", () => { fs.renameSync(at(`${REPO}/.git`), at("aside")); fs.mkdirSync(at(`${REPO}/.git`)); return () => { fs.rmSync(at(`${REPO}/.git`), { recursive: true }); fs.renameSync(at("aside"), at(`${REPO}/.git`)); }; }],
    ["blob", () => { const id = git(at(REPO), "rev-parse", "HEAD:a.ts").trim(), f = at(`${REPO}/.git/objects/${id.slice(0, 2)}/${id.slice(2)}`); fs.renameSync(f, at("aside")); return () => fs.renameSync(at("aside"), f); }],
  ];
  for (const [what, breakIt] of damage) {
    await send(file(`${REPO}/a.ts`, "laptop\n"), file(`${REPO}/new.ts`, "laptop only\n"));
    const mend = breakIt();
    const r = await send();
    expect([what, read(`${REPO}/a.ts`)]).toEqual([what, "laptop\n"]);
    expect([what, r.kept?.some((k) => k.path === `${REPO}/a.ts` && k.error.length > 0)]).toEqual([what, true]);
    // A launch goes on: nothing failed to be written.
    expect([what, r.errors]).toEqual([what, []]);
    if (what !== "blob") expect(read(`${REPO}/new.ts`)).toBe("laptop only\n");
    mend();
    const again = await send();
    expect([what, read(`${REPO}/a.ts`), again.kept, fs.existsSync(at(`${REPO}/new.ts`))]).toEqual([what, "committed\n", undefined, false]);
  }
});

test("a broken .git inside a repo is not answered for by the repo around it", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  fs.mkdirSync(at(`${REPO}/vendor/lib`), { recursive: true });
  write(`${REPO}/vendor/lib/.git`, "gitdir: /nowhere\n");
  await send(file(`${REPO}/vendor/lib/x.ts`, "laptop\n"));
  const r = await send();
  expect(read(`${REPO}/vendor/lib/x.ts`)).toBe("laptop\n");
  expect(r.kept?.map((k) => k.path)).toEqual([`${REPO}/vendor/lib/x.ts`]);
});

test("a stray .git in a subfolder hides nothing, whichever of the two checkouts tracks the file", async () => {
  checkout(REPO, { "cli/src/outer.ts": "outer HEAD\n", "cli/src/both.ts": "outer HEAD\n" });
  git(at("."), "init", "-q", at(`${REPO}/cli/src`));
  write(`${REPO}/cli/src/inner.ts`, "inner HEAD\n");
  git(at(`${REPO}/cli/src`), "add", "inner.ts", "both.ts");
  git(at(`${REPO}/cli/src`), "commit", "-qm", "stray");
  const names = ["outer.ts", "both.ts", "inner.ts", "neither.ts"];
  await send(...names.map((n) => file(`${REPO}/cli/src/${n}`, "laptop\n")));
  // The inner checkout moves on while the file holds the laptop's bytes.
  write(`${REPO}/cli/src/both.ts`, "inner HEAD\n");
  git(at(`${REPO}/cli/src`), "commit", "-qm", "second", "both.ts");
  fs.writeFileSync(at(`${REPO}/cli/src/both.ts`), "laptop\n");
  const r = await send();
  expect(read(`${REPO}/cli/src/outer.ts`)).toBe("outer HEAD\n");
  expect(read(`${REPO}/cli/src/inner.ts`)).toBe("inner HEAD\n");
  // Two committed versions and no telling which is meant: the file stays.
  expect(read(`${REPO}/cli/src/both.ts`)).toBe("laptop\n");
  expect(r.released).toEqual([`${REPO}/cli/src/both.ts`]);
  expect(r.pruned).toEqual([`${REPO}/cli/src/neither.ts`]);
});

test("a worktree answers with its own HEAD, inside its repo's folder or beside it", async () => {
  checkout(REPO, { "a.ts": "main\n" });
  for (const tree of [`${REPO}/trees/inside`, "src/beside"]) {
    git(at(REPO), "worktree", "add", "-q", "-b", path.basename(tree), at(tree));
    write(`${tree}/a.ts`, `${tree}\n`); write(`${tree}/only.ts`, "branch only\n");
    git(at(tree), "add", "-A"); git(at(tree), "commit", "-qm", "branch");
    await send(file(`${tree}/a.ts`, "laptop\n"), file(`${tree}/only.ts`, "laptop\n"));
    const r = await send();
    expect([read(`${tree}/a.ts`), read(`${tree}/only.ts`), read(`${REPO}/a.ts`)]).toEqual([`${tree}\n`, "branch only\n", "main\n"]);
    expect([r.pruned, r.errors, status(tree)]).toEqual([[], [], ""]);
  }
});

test("a worktree under a project that stays registered keeps its files when its own registration goes", async () => {
  checkout("work/app", { "a.ts": "main\n" });
  git(at("work/app"), "worktree", "add", "-q", "-b", "side", at("work/app/trees/side"));
  write("work/app/trees/side/only.ts", "branch only\n");
  git(at("work/app/trees/side"), "add", "-A"); git(at("work/app/trees/side"), "commit", "-qm", "branch");
  const withRoots = async (roots: string[], ...entries: BundleInput[]) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
    source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
    target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: roots,
  }).bytes));
  await withRoots(["work/app", "work/app/trees/side"], file("work/app/trees/side/only.ts", "laptop\n"));
  const r = await withRoots(["work/app"]);
  expect(fs.existsSync(at("work/app/trees/side/only.ts"))).toBe(true);
  expect(r.pruned).toEqual([]);
});

test("a registered project whose git cannot be read keeps its files", async () => {
  checkout("work/app", { "a.ts": "main\n" });
  const push = async (...entries: BundleInput[]) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
    source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
    target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: ["work/app"],
  }).bytes));
  await push(file("work/app/a.ts", "laptop\n"));
  fs.writeFileSync(at("work/app/.git/index"), "broken");
  const r = await push();
  expect(read("work/app/a.ts")).toBe("laptop\n");
  expect(r.kept?.map((k) => k.path)).toEqual(["work/app/a.ts"]);
});

test("symlinks: a tracked link stays and the file behind it goes back, a committed link comes back as a link, a path through a linked folder touches nothing", async () => {
  checkout(REPO, { "CLAUDE.md": "committed rules\n", "real/x.ts": "committed x\n", "target.ts": "target\n", "link.ts": "a file for now\n" });
  fs.symlinkSync("CLAUDE.md", at(`${REPO}/AGENTS.md`));
  fs.symlinkSync("real", at(`${REPO}/linked`));
  git(at(REPO), "add", "-A"); git(at(REPO), "commit", "-qm", "links");
  await send({ ...file(`${REPO}/AGENTS.md`, "laptop rules\n"), kind: "agents-md" }, file(`${REPO}/link.ts`, "laptop\n"));
  expect(read(`${REPO}/CLAUDE.md`)).toBe("laptop rules\n");
  // HEAD moves to a link while the laptop's file is still in its place.
  const sent = fs.readFileSync(at(`${REPO}/link.ts`));
  fs.rmSync(at(`${REPO}/link.ts`)); fs.symlinkSync("target.ts", at(`${REPO}/link.ts`));
  git(at(REPO), "commit", "-qm", "a link now", "link.ts");
  fs.rmSync(at(`${REPO}/link.ts`)); fs.writeFileSync(at(`${REPO}/link.ts`), sent, { mode: 0o600 });
  editStamp((stamp) => { stamp.files[`${REPO}/linked/x.ts`] = { sha: "x", written: sha256("committed x\n"), mode: "0600", kind: "verbatim" }; stamp.managed_roots.push(`${REPO}/linked/x.ts`); });
  const r = await send();
  expect(fs.readlinkSync(at(`${REPO}/AGENTS.md`))).toBe("CLAUDE.md");
  expect(read(`${REPO}/CLAUDE.md`)).toBe("committed rules\n");
  expect(fs.readlinkSync(at(`${REPO}/link.ts`))).toBe("target.ts");
  expect(read(`${REPO}/target.ts`)).toBe("target\n");
  expect(read(`${REPO}/real/x.ts`)).toBe("committed x\n");
  expect([r.errors, r.pruned, r.host_edited, status()]).toEqual([[], [], [], ""]);
});

test("a tracked file the host deleted on purpose stays deleted: that is the host's edit", async () => {
  checkout(REPO, { "a.ts": "committed\n", "b.ts": "committed\n" });
  await send(file(`${REPO}/a.ts`, "laptop\n"), file(`${REPO}/b.ts`, "laptop\n"));
  fs.rmSync(at(`${REPO}/a.ts`));
  git(at(REPO), "rm", "-qf", "b.ts");
  const r = await send();
  expect([fs.existsSync(at(`${REPO}/a.ts`)), fs.existsSync(at(`${REPO}/b.ts`))]).toEqual([false, false]);
  expect([r.errors, r.host_edited, r.restored]).toEqual([[], [], undefined]);
});

test("staged work is the host's: a file it staged, or staged for removal but kept, is left whole", async () => {
  checkout(REPO, { "a.ts": "committed\n", "b.ts": "committed\n" });
  await send(...["a.ts", "b.ts", "new.ts"].map((n) => file(`${REPO}/${n}`, "laptop\n")));
  git(at(REPO), "add", "a.ts", "new.ts");
  git(at(REPO), "rm", "-q", "--cached", "b.ts");
  const r = await send();
  for (const n of ["a.ts", "b.ts", "new.ts"]) expect(read(`${REPO}/${n}`)).toBe("laptop\n");
  expect(r.released?.sort()).toEqual([`${REPO}/a.ts`, `${REPO}/b.ts`, `${REPO}/new.ts`]);
});

test("what the loss left behind: entries marked removed are forgotten once the file is back as committed, and touch nothing while it is missing or edited", async () => {
  checkout(REPO, { "a.ts": "committed\n", "b.ts": "committed\n", "c.ts": "committed\n" });
  await send();
  editStamp((stamp) => { for (const n of ["a.ts", "b.ts", "c.ts"]) stamp.files[`${REPO}/${n}`] = { sha: "x", written: "x", mode: "0600", kind: "verbatim", removed: true }; });
  fs.rmSync(at(`${REPO}/b.ts`));
  write(`${REPO}/c.ts`, "recovered edit\n");
  const r = await send();
  expect(entry(`${REPO}/a.ts`)).toBeUndefined();
  expect(fs.existsSync(at(`${REPO}/b.ts`))).toBe(false);
  expect(read(`${REPO}/c.ts`)).toBe("recovered edit\n");
  expect([r.host_edited, r.errors]).toEqual([[`${REPO}/c.ts`], []]);
});

test("a settings file that merges the host's own keys is left whole, never stripped or reverted", async () => {
  checkout(REPO, { ".claude/settings.json": JSON.stringify({ env: { A: "1" } }) });
  const settings = (env: Record<string, string>) => send({ ...file(`${REPO}/.claude/settings.json`, JSON.stringify({ env })), kind: "claude-settings" });
  await settings({ A: "1", LAPTOP: "0" });
  const now = JSON.parse(read(`${REPO}/.claude/settings.json`));
  write(`${REPO}/.claude/settings.json`, JSON.stringify({ ...now, env: { ...now.env, HOST: "1" } }), 0o600);
  await settings({ A: "1", LAPTOP: "1" });
  const before = read(`${REPO}/.claude/settings.json`);
  expect(JSON.parse(before).env).toMatchObject({ HOST: "1", LAPTOP: "1" });
  const r = await send();
  expect(read(`${REPO}/.claude/settings.json`)).toBe(before);
  expect([r.released, r.host_edited, r.errors]).toEqual([[`${REPO}/.claude/settings.json`], [], []]);
});

test("the committed version comes through the checkout's own line endings", async () => {
  checkout(REPO, { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "one\r\n" });
  await send(file(`${REPO}/a.txt`, "laptop\n"));
  await send();
  expect(read(`${REPO}/a.txt`)).toBe("one\r\n");
});

test("a name spelled in another case is the tracked file when the disk says it is the same file", async () => {
  checkout(REPO, { "Notes.md": "committed\n" });
  await send(file(`${REPO}/notes.md`, "laptop\n"));
  // A Mac's disk gives both spellings one file; a hard link stands in for that here.
  fs.rmSync(at(`${REPO}/Notes.md`));
  if (!fs.existsSync(at(`${REPO}/notes.md`))) return;
  fs.linkSync(at(`${REPO}/notes.md`), at(`${REPO}/Notes.md`));
  const r = await send();
  expect(read(`${REPO}/Notes.md`)).toBe("committed\n");
  expect(r.pruned).toEqual([]);
});

test("a home folder that is itself a checkout: a tracked file goes back, an untracked one is pruned", async () => {
  write(".claude/skills/kept/SKILL.md", "committed skill\n");
  git(home, "init", "-q"); git(home, "add", ".claude/skills/kept/SKILL.md"); git(home, "commit", "-qm", "dotfiles");
  await send(file(".claude/skills/kept/SKILL.md", "laptop\n"), file(".claude/skills/gone/SKILL.md", "laptop\n"));
  const r = await send();
  expect(read(".claude/skills/kept/SKILL.md")).toBe("committed skill\n");
  expect(r.pruned).toEqual([".claude/skills/gone/SKILL.md"]);
});
