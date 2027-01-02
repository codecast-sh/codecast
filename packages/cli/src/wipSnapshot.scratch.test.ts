import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applySnapshotFastForward, remoteSnapshotScript } from "./wipSnapshot.js";

setDefaultTimeout(180_000);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "wipsnap-scratch-"));
const priorTmp = process.env.TMPDIR;
const priorPath = process.env.PATH;
afterAll(() => {
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  process.env.PATH = priorPath;
  fs.rmSync(root, { recursive: true, force: true });
});

test("the work brought home passes through folders only this user can open, and they go", async () => {
  const [local, host, tmp, bin] = ["local", "host", "tmp", "bin"].map((d) => path.join(root, d));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], { cwd, encoding: "utf8" }).trim();
  fs.mkdirSync(tmp);
  fs.mkdirSync(bin);
  git(root, "init", "-q", "-b", "main", local);
  fs.writeFileSync(path.join(local, "tracked.txt"), "v1\n");
  git(local, "add", ".");
  git(local, "commit", "-qm", "base");
  git(root, "clone", "-q", local, host);
  for (const dir of [local, host]) {
    git(dir, "config", "user.name", "t");
    git(dir, "config", "user.email", "t@t.t");
  }
  fs.writeFileSync(path.join(host, "tracked.txt"), "host edit\n");
  fs.writeFileSync(path.join(host, "notes.md"), "host notes\n");
  fs.writeFileSync(path.join(local, "notes.md"), "laptop notes\n");
  const ref = "refs/codecast/back/main";
  execFileSync("sh", ["-c", remoteSnapshotScript({ cwd: host, ref })]);
  git(local, "fetch", "-q", "--force", host, `${ref}:${ref}`);

  // A git that writes down the modes of what lies in the temp folder each time it is started.
  const seen = path.join(root, "seen");
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\nfind '${tmp}' -mindepth 1 -path '*codecast-back-*' -exec ls -ld {} + >>'${seen}' 2>/dev/null\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.TMPDIR = tmp;
  process.env.PATH = `${bin}:${priorPath}`;

  expect(await applySnapshotFastForward(local, ref)).toMatchObject({ ok: true, conflicts: ["notes.md"] });
  expect(fs.readFileSync(path.join(local, "tracked.txt"), "utf8")).toBe("host edit\n");
  const lines = fs.readFileSync(seen, "utf8").trim().split("\n");
  for (const name of ["patch", "theirs", "base"]) expect(lines.some((l) => l.endsWith(`/${name}`))).toBe(true);
  for (const line of lines) expect(line).toMatch(/^(?:drwx------|-rw-------)/);
  expect(fs.readdirSync(tmp).filter((n) => n.startsWith("codecast-back-"))).toEqual([]);
});

test("work brought home that names a place outside the folder changes nothing, and nothing is merged through a link", async () => {
  process.env.PATH = priorPath;
  const base = fs.mkdtempSync(path.join(root, "named-"));
  const [local, host] = ["local", "host"].map((d) => path.join(base, d));
  const git = (cwd: string, args: string[], input?: Buffer | string) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", ...args], { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] }).trim();
  git(base, ["init", "-q", "-b", "main", local]);
  fs.writeFileSync(path.join(local, "tracked.txt"), "v1\n");
  git(local, ["add", "."]);
  git(local, ["commit", "-qm", "base"]);
  git(base, ["clone", "-q", local, host]);
  const outside = path.join(base, "outside.txt");
  fs.writeFileSync(outside, "mine\n");
  const ref = "refs/codecast/back/main";
  const body = git(host, ["hash-object", "-w", "--stdin"], "theirs\n");
  const tracked = git(host, ["rev-parse", "HEAD:tracked.txt"]);
  const tree = (entries: Array<[string, string, string]>) =>
    git(host, ["hash-object", "-t", "tree", "-w", "--literally", "--stdin"], Buffer.concat(entries.flatMap(([mode, name, sha]) => [Buffer.from(`${mode} ${name}\0`), Buffer.from(sha, "hex")])));
  const bring = async (entry: [string, string, string]) => {
    git(host, ["update-ref", ref, git(host, ["commit-tree", tree([entry, ["100644", "tracked.txt", tracked]]), "-p", "HEAD", "-m", "work"])]);
    git(local, ["fetch", "-q", "--force", host, `${ref}:${ref}`]);
    return applySnapshotFastForward(local, ref, { start: "HEAD" });
  };

  expect(await bring(["40000", "..", tree([["100644", "outside.txt", body]])])).toMatchObject({ ok: false });
  expect(fs.readFileSync(outside, "utf8")).toBe("mine\n");

  const config = fs.readFileSync(path.join(local, ".git/config"), "utf8");
  expect(await bring(["40000", ".git", tree([["100644", "config", body]])])).toMatchObject({ ok: false });
  expect(fs.readFileSync(path.join(local, ".git/config"), "utf8")).toBe(config);

  fs.symlinkSync(outside, path.join(local, "link.txt"));
  expect(await bring(["100644", "link.txt", body])).toMatchObject({ ok: true, kept: ["link.txt"] });
  fs.symlinkSync(base, path.join(local, "dir"));
  expect(await bring(["40000", "dir", tree([["100644", "outside.txt", body]])])).toMatchObject({ ok: true, kept: ["dir/outside.txt"] });
  expect(fs.readFileSync(outside, "utf8")).toBe("mine\n");
});
