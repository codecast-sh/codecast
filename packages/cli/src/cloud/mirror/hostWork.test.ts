/** A file the laptop sends into a checkout that is no registered project never replaces work the host has not committed (ct-117902). */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { MIRROR_STAMP_REL, readStamp, verifyMirrorStamp } from "./apply";
import { apply, home, read, useHostHome, write } from "./apply.testkit";
import { buildMirrorBundle, parseMirrorBundle, type BundleInput } from "./bundle";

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
