/** A file the laptop sends into a checkout that is no registered project never replaces work the host has not committed (ct-117902). */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { readHostReadiness } from "../hostReadiness";
import { MIRROR_STAMP_REL, mirrorVerifyAnswer, readStamp, verifyMirrorStamp } from "./apply";
import { apply, home, read, useHostHome, write } from "./apply.testkit";
import { buildMirrorBundle, parseMirrorBundle, type BundleInput } from "./bundle";
import { claudeProjectDirName } from "../../projectPathResolver";
import { pullHostMemory } from "./memoryBack";
import { mirrorHomeToHost, type MirrorDeps } from "./push";
import type { LocalMirrorStamps } from "./laptopStamps";

useHostHome();

const REPO = "src/app";
const A = `${REPO}/a.ts`;
const at = (rel: string) => path.join(home, rel);
const file = (path: string, text: string, kind: BundleInput["kind"] = "verbatim"): BundleInput => ({ path, kind, mode: "0600", bytes: Buffer.from(text) });
const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function checkout(rel: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) write(`${rel}/${name}`, text);
  git(home, "init", "-q", at(rel));
  git(at(rel), "add", "-A");
  git(at(rel), "commit", "-qm", "initial");
}
const send = async (...entries: BundleInput[]) => apply(await parseMirrorBundle(buildMirrorBundle(entries, {
  source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" },
  target_home: home, managed_roots: [".claude", ...entries.map((e) => e.path)], project_roots: [],
}).bytes));

test("a first send keeps an uncommitted edit, says so once, and says it again when the laptop's version changes", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  write(A, "host work\n");
  const first = await send(file(A, "laptop\n"));
  expect(read(A)).toBe("host work\n");
  expect([first.host_edited, first.left, first.errors]).toEqual([[A], [A], []]);
  const second = await send(file(A, "laptop\n"));
  expect(read(A)).toBe("host work\n");
  expect([second.host_edited, second.left, second.errors]).toEqual([[], undefined, []]);
  // Said and settled for now: the host counts as in step, so nothing is pushed again for it.
  expect(verifyMirrorStamp(home)?.complete).toBe(true);
  expect((await send(file(A, "laptop, newer\n"))).left).toEqual([A]);
  // The host touches the file: the next check asks again.
  await send(file(A, "laptop, newer\n"));
  write(A, "host work, more\n");
  expect(verifyMirrorStamp(home)?.complete).toBe(false);
  await send(file(A, "laptop, newer\n"));
  expect(read(A)).toBe("host work, more\n");
});

test("committing or discarding the edit settles it: the next push brings the laptop's version", async () => {
  checkout(REPO, { "a.ts": "committed\n", "b.ts": "committed\n" });
  const both = [file(A, "laptop\n"), file(`${REPO}/b.ts`, "laptop\n")];
  write(A, "host work\n"); write(`${REPO}/b.ts`, "host work\n");
  await send(...both);
  git(at(REPO), "commit", "-qm", "keep a", "a.ts");
  git(at(REPO), "checkout", "--", "b.ts");
  const r = await send(...both);
  expect([read(A), read(`${REPO}/b.ts`)]).toEqual(["laptop\n", "laptop\n"]);
  expect(git(at(REPO), "show", "HEAD:a.ts")).toBe("host work\n");
  expect([r.host_edited, r.errors]).toEqual([[], []]);
  expect(readStamp(home)!.files[A]!.left).toBeUndefined();
  // And from here it is the mirror's: no longer sent, it goes back to HEAD.
  await send();
  expect([read(A), read(`${REPO}/b.ts`)]).toEqual(["host work\n", "committed\n"]);
});

test("the host asks to be sent to again once the work is committed, or a chmod undone, though no byte changed", async () => {
  checkout(REPO, { "a.ts": "committed\n", "run.sh": "echo\n" });
  const run = `${REPO}/run.sh`;
  const both = [file(A, "laptop\n"), file(run, "laptop\n")];
  write(A, "host work\n"); fs.chmodSync(at(run), 0o755);
  await send(...both);
  await send(...both);
  // The push asks this before it sends, and skips a host that is in step.
  expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
  git(at(REPO), "commit", "-qm", "keep a", "a.ts");
  const committed = await mirrorVerifyAnswer(home);
  expect([committed.complete, committed.hash]).toEqual([false, ""]);
  await send(...both);
  expect([read(A), read(run)]).toEqual(["laptop\n", "echo\n"]);
  expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
  fs.chmodSync(at(run), 0o644);
  expect((await mirrorVerifyAnswer(home)).complete).toBe(false);
  await send(...both);
  expect(read(run)).toBe("laptop\n");
  const settled = await mirrorVerifyAnswer(home);
  expect([settled.complete, settled.hash]).toEqual([true, readStamp(home)!.hash]);
});

test("the real push brings the laptop's version after a commit, and skips the host while the work is uncommitted", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  write(A, "host work\n");
  let stamps: LocalMirrorStamps = {};
  const built = buildMirrorBundle([file(A, "laptop\n")], { source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" }, target_home: home, managed_roots: [".claude", A], project_roots: [] });
  const deps: Partial<MirrorDeps> = {
    readConfig: () => ({ user_id: "u1" }) as never, readProjects: () => [], log: () => {}, pullMemory: async () => ({ written: 0, reconciled: [] }) as never,
    readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; },
    build: async () => built,
    readStamp: () => mirrorVerifyAnswer(home),
    push: async (_host, bytes) => { const result = await apply(await parseMirrorBundle(bytes)); return { pushed: true, hash: result.hash, result }; },
  };
  const push = () => mirrorHomeToHost({ id: "h", host: "h", user: "u", home } as never, { deps });
  await push(); await push();
  expect((await push()).skipped).toBe("in step");
  expect(read(A)).toBe("host work\n");
  git(at(REPO), "commit", "-qm", "keep a", "a.ts");
  expect((await push()).pushed).toBe(true);
  expect(read(A)).toBe("laptop\n");
  expect((await push()).skipped).toBe("in step");
});

// A memory file is written on both sides, so the push reads the host's first and
// the laptop's next version already holds it. ct-117902's second review: the kept
// entry read as delivered, and the pull after it put the host's old text over the
// laptop's newer one.
for (const layout of ["~/.claude is a repository that does not track them", "the home is a repository that does"]) for (const race of [false, true]) {
  test(`the laptop's newer memory survives the pushes after a first one that met the host's own: ${layout}${race ? ", edited between the pull and the push" : ""}`, async () => {
    const laptop = path.join(home, "../laptop-" + path.basename(home));
    try {
      const project = { host: "u@h", sourceRoot: `${laptop}/src/app`, targetRoot: at(REPO), hostId: "h" };
      const mem = (root: string) => `.claude/projects/${claudeProjectDirName(root)}/memory`;
      const mine = (name: string) => path.join(laptop, mem(project.sourceRoot), name), theirs = (name: string) => `${mem(project.targetRoot)}/${name}`;
      const names = ["m.md", "MEMORY.md"];
      const tracked = layout.startsWith("the home");
      write(theirs("m.md"), "committed\n"); write(theirs("MEMORY.md"), "- [M](m.md)\n");
      write(".claude/README.md", "x\n");
      const root = tracked ? home : at(".claude");
      git(home, "init", "-q", root); git(root, "add", ...(tracked ? names.map(theirs) : ["README.md"])); git(root, "commit", "-qm", "initial");
      write(theirs("m.md"), "host older note\n"); write(theirs("h.md"), "host\n"); write(theirs("MEMORY.md"), "- [M](m.md)\n- [Host](h.md)\n");
      fs.utimesSync(at(theirs("m.md")), 1_000_000_000, 1_000_000_000);
      fs.mkdirSync(path.dirname(mine("x")), { recursive: true });
      fs.writeFileSync(mine("m.md"), "laptop newer note\n"); fs.writeFileSync(mine("lap.md"), "lap\n"); fs.writeFileSync(mine("MEMORY.md"), "- [M](m.md)\n- [Laptop](lap.md)\n");
      let stamps: LocalMirrorStamps = {}, sends = 0;
      const deps: Partial<MirrorDeps> = {
        readConfig: () => ({ user_id: "u1" }) as never, readProjects: () => [project], log: () => {},
        readLocalStamps: () => structuredClone(stamps), writeLocalStamps: (next) => { stamps = next; },
        readStamp: () => mirrorVerifyAnswer(home),
        pullMemory: (_host, projects, stamp) => pullHostMemory({ laptopHome: laptop, hostHome: home, projects, stamp, read: async (dirs, want) => dirs.flatMap((dir) => fs.readdirSync(at(dir)).map((name) => {
          const rel = `${dir}/${name}`, content = read(rel);
          return { rel, sha: createHash("sha256").update(content).digest("hex"), mtime: fs.statSync(at(rel)).mtimeMs / 1000, ...(want.includes(rel) ? { content } : {}) };
        })) }),
        build: async (opts) => {
          const files = fs.readdirSync(path.dirname(mine("x"))).map((name) => file(theirs(name), fs.readFileSync(mine(name), "utf8")));
          return buildMirrorBundle(files, { source: { device_id: "laptop-1", user_id: "u1", home: laptop, platform: "darwin", cast_version: "1" }, target_home: home, managed_roots: [".claude"], project_roots: [], reconciled: opts.reconciled });
        },
        push: async (_host, bytes) => {
          if (race && !sends++) { write(theirs("m.md"), "host older note, more\n"); fs.utimesSync(at(theirs("m.md")), 1_000_000_001, 1_000_000_001); write(theirs("MEMORY.md"), "- [M](m.md), more\n- [Host](h.md)\n"); }
          const result = await apply(await parseMirrorBundle(bytes)); return { pushed: true, hash: result.hash, result };
        },
      };
      const push = () => mirrorHomeToHost({ id: "h", host: "h", user: "u", home } as never, { deps });
      for (let i = 0; i < 4; i++) {
        await push();
        expect(fs.readFileSync(mine("m.md"), "utf8")).toBe("laptop newer note\n");
        expect(fs.readFileSync(mine("MEMORY.md"), "utf8")).toBe("- [M](m.md)\n- [Laptop](lap.md)\n- [Host](h.md)\n");
      }
      expect((await push()).skipped).toBe("in step");
      expect(names.map((name) => read(theirs(name)))).toEqual(names.map((name) => fs.readFileSync(mine(name), "utf8")));
      expect(fs.readFileSync(mine("h.md"), "utf8")).toBe("host\n");
    } finally { fs.rmSync(laptop, { recursive: true, force: true }); }
  });
}

test("while git cannot be read, kept work stays kept and the host stays in step", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  write(A, "host work\n");
  await send(file(A, "laptop\n"));
  await send(file(A, "laptop\n"));
  fs.writeFileSync(at(`${REPO}/.git/index`), "broken");
  expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
});

test("what the mirror wrote through a link's target is not taken for the host's work", async () => {
  checkout(REPO, { "CLAUDE.md": "committed\n" });
  fs.symlinkSync("CLAUDE.md", at(`${REPO}/AGENTS.md`));
  git(at(REPO), "add", "-A"); git(at(REPO), "commit", "-qm", "link");
  await send(file(`${REPO}/CLAUDE.md`, "laptop rules\n", "claude-md"));
  // The laptop has two files where the host has one: the file's own entry stands, push after push.
  for (const rules of ["laptop rules\n", "laptop rules\n", "laptop rules 2\n", "laptop rules 2\n"]) {
    const r = await send(file(`${REPO}/CLAUDE.md`, rules, "claude-md"), file(`${REPO}/AGENTS.md`, "other rules\n", "agents-md"));
    expect([r.left, r.host_edited, r.errors]).toEqual([undefined, [], []]);
    expect(read(`${REPO}/CLAUDE.md`)).toBe(rules);
  }
  expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
  // An edit made there since is.
  write(`${REPO}/CLAUDE.md`, "host rules\n");
  const stamp = readStamp(home)!;
  delete stamp.files[`${REPO}/AGENTS.md`];
  write(MIRROR_STAMP_REL, JSON.stringify(stamp));
  expect((await send(file(`${REPO}/AGENTS.md`, "other rules\n", "agents-md"))).left).toEqual([`${REPO}/AGENTS.md`]);
  expect(read(`${REPO}/CLAUDE.md`)).toBe("host rules\n");
});

for (const [linkName, fileName] of [["AGENTS.md", "CLAUDE.md"], ["CLAUDE.md", "AGENTS.md"]] as const) {
  test(`${linkName} linked to ${fileName}, other text sent for each: the file's own wins from the first push on, the push says so, and nobody is said to have edited it`, async () => {
    checkout(REPO, { [fileName]: "committed\n" });
    fs.symlinkSync(fileName, at(`${REPO}/${linkName}`));
    git(at(REPO), "add", "-A"); git(at(REPO), "commit", "-qm", "link");
    const F = `${REPO}/${fileName}`, L = `${REPO}/${linkName}`;
    const kind = (name: string) => name === "CLAUDE.md" ? "claude-md" as const : "agents-md" as const;
    const own = (text: string) => file(F, text, kind(fileName)), link = (text: string) => file(L, text, kind(linkName));
    const both = async (text: string, other = "link text\n") => {
      const r = await send(own(text), link(other));
      expect([r.left, r.host_edited, r.errors]).toEqual([undefined, [], []]);
      expect(r.linked).toEqual(text === other ? undefined : [{ path: L, to: F }]);
      expect(read(F)).toBe(text);
      expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
      expect(readHostReadiness(at(".codecast")).mirror).toMatchObject({ complete: true, host_edited: [] });
    };
    await both("v1\n"); await both("v2\n"); await both("v2\n");
    // A commit changes nothing about whose file it is.
    git(at(REPO), "commit", "-qam", "mirror's text");
    expect((await mirrorVerifyAnswer(home)).complete).toBe(true);
    await both("v3\n");
    await both("same\n", "same\n"); await both("v4\n", "same\n");
    // Only the link's name is still sent: its text arrives once the file's own entry is gone.
    expect((await send(link("link text\n"))).linked).toEqual([{ path: L, to: F }]);
    const alone = await send(link("link text\n"));
    expect([alone.linked, alone.host_edited, alone.errors, read(F)]).toEqual([undefined, [], [], "link text\n"]);
    // Sent under its own name again, the file is its own.
    await both("v5\n");
    // The host's edit is kept, and said.
    write(F, "host rules\n");
    const r = await send(own("v6\n"), link("link text\n"));
    expect(read(F)).toBe("host rules\n");
    expect(r.host_edited).toEqual([F]);
    // The laptop's log names what was held back.
    write(F, "v5\n");
    const said: string[] = [];
    await mirrorHomeToHost({ id: "h", host: "h", user: "u", home } as never, { force: true, deps: {
      readConfig: () => ({ user_id: "u1" }) as never, readProjects: () => [], log: (m) => { said.push(m); }, readLocalStamps: () => ({}), writeLocalStamps: () => {}, readStamp: () => mirrorVerifyAnswer(home),
      build: async () => buildMirrorBundle([own("v6\n"), link("link text\n")], { source: { device_id: "laptop-1", user_id: "u1", home: "/Users/dev", platform: "darwin", cast_version: "1" }, target_home: home, managed_roots: [".claude", F, L], project_roots: [] }),
      push: async (_host, bytes) => { const result = await apply(await parseMirrorBundle(bytes)); return { pushed: true, hash: result.hash, result }; },
    } });
    expect(said.join("\n")).toContain(`${L} (link to ${F})`);
    expect(read(F)).toBe("v6\n");
  });
  test(`${linkName} linked to ${fileName}, host text uncommitted before the first push: kept and reported under the file's own name`, async () => {
    checkout(REPO, { [fileName]: "committed\n" });
    fs.symlinkSync(fileName, at(`${REPO}/${linkName}`));
    git(at(REPO), "add", "-A"); git(at(REPO), "commit", "-qm", "link");
    const F = `${REPO}/${fileName}`, L = `${REPO}/${linkName}`;
    write(F, "host rules\n");
    for (const other of ["link text\n", "own text\n"]) {
      const r = await send(file(F, "own text\n", "claude-md"), file(L, other, "claude-md"));
      expect([read(F), r.linked, r.errors]).toEqual(["host rules\n", [{ path: L, to: F }], []]);
      expect(readStamp(home)!.files[F]!.left?.work).toBeTruthy();
    }
  });
}

test("a home checkout git cannot read keeps its files; one with no commit yet is still brought up to date", async () => {
  const S = ".claude/skills/s/SKILL.md", U = ".claude/skills/u/SKILL.md";
  write(S, "old\n");
  git(home, "init", "-q");
  await send(file(S, "laptop\n"));
  expect(read(S)).toBe("laptop\n");
  write(U, "committed\n");
  git(home, "add", U); git(home, "commit", "-qm", "dotfiles");
  write(U, "host work\n");
  fs.writeFileSync(at(".git/index"), "broken");
  const r = await send(file(S, "laptop\n"), file(U, "laptop\n"));
  expect(read(U)).toBe("host work\n");
  expect([r.left, r.errors]).toEqual([[U], []]);
});

test("a file marked removed and since recovered with an edit is kept when the laptop sends it again", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  await send();
  const stamp = readStamp(home)!;
  stamp.files[A] = { sha: "x", written: "x", mode: "0600", kind: "verbatim", removed: true };
  write(MIRROR_STAMP_REL, JSON.stringify(stamp));
  write(A, "recovered edit\n");
  const r = await send(file(A, "laptop\n"));
  expect(read(A)).toBe("recovered edit\n");
  expect(r.left).toEqual([A]);
});

test("an untouched file is still updated, on the first send and after", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  expect((await send(file(A, "laptop\n"))).applied).toEqual([A]);
  expect((await send(file(A, "laptop 2\n"))).applied).toEqual([A]);
  expect(read(A)).toBe("laptop 2\n");
});

test("a staged edit, a new file git does not track, and a chmod are work too", async () => {
  checkout(REPO, { "a.ts": "committed\n", "run.sh": "echo\n" });
  write(A, "staged work\n"); git(at(REPO), "add", "a.ts");
  write(`${REPO}/new.ts`, "a new file\n");
  fs.chmodSync(at(`${REPO}/run.sh`), 0o755);
  const names = [A, `${REPO}/new.ts`, `${REPO}/run.sh`];
  const r = await send(...names.map((n) => file(n, "laptop\n")));
  expect(names.map(read)).toEqual(["staged work\n", "a new file\n", "echo\n"]);
  expect(r.left?.sort()).toEqual(names.sort());
});

test("instruction and settings files keep the host's uncommitted text whole, and a link's target with them", async () => {
  checkout(REPO, { "CLAUDE.md": "committed\n", ".claude/settings.json": "{}" });
  fs.symlinkSync("CLAUDE.md", at(`${REPO}/AGENTS.md`));
  git(at(REPO), "add", "-A"); git(at(REPO), "commit", "-qm", "link");
  write(`${REPO}/CLAUDE.md`, "host rules\n");
  write(`${REPO}/.claude/settings.json`, '{"env":{"A":"host"}}');
  const entries = [file(`${REPO}/AGENTS.md`, "laptop rules\n", "agents-md"), file(`${REPO}/.claude/settings.json`, '{"env":{"A":"laptop"}}', "claude-settings")];
  await send(...entries);
  const again = await send(file(`${REPO}/AGENTS.md`, "laptop rules 2\n", "agents-md"), file(`${REPO}/.claude/settings.json`, '{"env":{"A":"laptop 2"}}', "claude-settings"));
  expect(read(`${REPO}/CLAUDE.md`)).toBe("host rules\n");
  expect(read(`${REPO}/.claude/settings.json`)).toBe('{"env":{"A":"host"}}');
  expect(again.errors).toEqual([]);
});

test("git cannot be read: the host's file is kept", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  fs.writeFileSync(at(`${REPO}/.git/index`), "broken");
  const r = await send(file(A, "laptop\n"));
  expect(read(A)).toBe("committed\n");
  expect([r.left, r.errors]).toEqual([[A], []]);
});

test("a kept file the laptop stops sending is never pruned, tracked or not, and its entry is forgotten", async () => {
  checkout(REPO, { "a.ts": "committed\n" });
  write(A, "host work\n"); write(`${REPO}/new.ts`, "a new file\n");
  await send(file(A, "laptop\n"), file(`${REPO}/new.ts`, "laptop\n"));
  // Even if the host's file comes to hold what the laptop sent.
  write(`${REPO}/new.ts`, "laptop\n");
  const r = await send();
  expect([read(A), read(`${REPO}/new.ts`)]).toEqual(["host work\n", "laptop\n"]);
  expect([r.host_edited, r.pruned, r.errors]).toEqual([[], [], []]);
  expect(readStamp(home)!.files[A]).toBeUndefined();
});

test("outside a checkout, and for untracked config in a home that is a checkout, the mirror still brings the laptop's version", async () => {
  write(".claude/skills/s/SKILL.md", "old\n");
  await send(file(".claude/skills/s/SKILL.md", "laptop\n"));
  expect(read(".claude/skills/s/SKILL.md")).toBe("laptop\n");
  write(".claude/skills/t/SKILL.md", "old\n"); write(".claude/skills/u/SKILL.md", "committed\n");
  git(home, "init", "-q"); git(home, "add", ".claude/skills/u/SKILL.md"); git(home, "commit", "-qm", "dotfiles");
  write(".claude/skills/u/SKILL.md", "host work\n");
  await send(...["s", "t", "u"].map((n) => file(`.claude/skills/${n}/SKILL.md`, "laptop\n")));
  expect([read(".claude/skills/t/SKILL.md"), read(".claude/skills/u/SKILL.md")]).toEqual(["laptop\n", "host work\n"]);
});
