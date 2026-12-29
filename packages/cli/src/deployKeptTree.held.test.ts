// On a machine whose never-touch list covers a deploy target's kept tree, a deploy step removes nothing: a tree it did
// not leave itself stays byte for byte as it is, and the step takes the next name (deployAtCommit.ts keptTree). Real
// git and real workspaces, in a repository made for each test.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keptTree, stepCheckout } from "./deployAtCommit";
import { readState } from "./workspace/contract";

setDefaultTimeout(60_000);

let root: string;
let repo: string;
let savedDir: string | undefined;
let said: string[];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir: string, rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); };
const hold = (value: unknown) => write(path.join(root, "home"), "host-trees.json", JSON.stringify({ hold: value }));
const holdHost = () => hold({ host: "kept for now" });
const tree = (n = 1) => path.join(repo, ".codecast", "worktrees", n === 1 ? "deploy-web" : `deploy-web-${n}`);
const trees = () => fs.readdirSync(path.join(repo, ".codecast", "worktrees")).sort();
const beside = (file: string) => path.join(repo, ".git", "codecast", file);
const manifest = (install: string, more = "") => write(repo, ".codecast/workspace.toml", `[setup]\ncopy = [".env"]\ninstall = ["echo ${install} >> .codecast/installs"]\n${more}`);
const copyList = (...files: string[]) => write(repo, ".codecast/workspace.toml", `[setup]\ncopy = ${JSON.stringify(files)}\ninstall = ["echo one >> .codecast/installs"]\n`);
const installs = (dir: string) => fs.readFileSync(path.join(dir, ".codecast", "installs"), "utf8");

/** main moves on by one commit writing `files`, and the checkout stays where it is. */
function land(files: Record<string, string>): string {
  const work = path.join(root, "work");
  if (!fs.existsSync(work)) {
    git(root, "clone", "-q", path.join(root, "origin.git"), work);
    git(work, "config", "user.name", "Test");
    git(work, "config", "user.email", "test@example.invalid");
  }
  for (const [rel, text] of Object.entries(files)) write(work, rel, text);
  git(work, "add", "-A", "-f");
  git(work, "commit", "-qm", "on main");
  git(work, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");
  return git(work, "rev-parse", "HEAD");
}

/** One deploy step at `sha`: its tree made or moved, set up, `command` run in it, and let go. */
async function step(sha: string, command: (dir: string) => void = () => {}): Promise<string> {
  const got = await keptTree("web", (line) => said.push(line))(repo, sha);
  await got.setup();
  expect(git(got.path, "rev-parse", "HEAD")).toBe(sha);
  command(got.path);
  await got.release();
  return got.path;
}

/** Every file of `dir` with its content and time, and everything git and codecast keep about the tree elsewhere. */
function shot(dir: string): Record<string, string> {
  const seen: Record<string, string> = {};
  const walk = (at: string) => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const p = path.join(at, e.name);
      if (e.isDirectory()) {
        try { walk(p); } catch { seen[p] = "closed"; }
      } else seen[p] = `${fs.statSync(p).mtimeMs} ${fs.readFileSync(p, "base64")}`;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  const name = path.basename(dir);
  seen.branch = git(repo, "rev-parse", `refs/heads/codecast/${name}`);
  seen.entry = ["HEAD", "gitdir", "logs/HEAD"].map((f) => fs.readFileSync(path.join(repo, ".git", "worktrees", name, f), "utf8")).join("\n");
  seen.record = JSON.stringify(readState(repo, name));
  return seen;
}

let first: string;
beforeEach(() => {
  savedDir = process.env.CODECAST_DIR;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deploy-held-")));
  process.env.CODECAST_DIR = path.join(root, "home");
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.invalid");
  write(repo, ".gitignore", ".codecast/\n.env\n*.local\n");
  write(repo, "app.txt", "one\n");
  write(repo, "other.txt", "other\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  git(repo, "remote", "add", "origin", path.join(root, "origin.git"));
  git(repo, "push", "-q", "-u", "origin", "main");
  first = git(repo, "rev-parse", "HEAD");
  manifest("one");
  write(repo, ".env", "KEY=one\n");
  said = [];
});
afterEach(() => {
  try { fs.chmodSync(path.join(tree(), "closed"), 0o755); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
  if (savedDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = savedDir;
});

/** What can become of a kept tree between two steps, and what the line says of it. */
const CASES: Array<[string, string, (dir: string) => void]> = [
  ["an unsaved file", "it holds files that are not committed", (d) => write(d, "other.txt", "edited\n")],
  ["an untracked file", "it holds files that are not committed", (d) => write(d, "new.txt", "new\n")],
  ["a commit somebody made in it", "it is not at the commit the deploy step left it at", (d) => { write(d, "other.txt", "edited\n"); git(d, "commit", "-qam", "work"); }],
  ["a detached HEAD", "it is not on the branch the deploy step left it on", (d) => { git(d, "checkout", "-q", "--detach"); }],
  ["no record of the step", "the deploy step has no record of it", () => fs.rmSync(beside("deploy-web.head"), { force: true })],
  ["another list of shared folders", "it was made with another list of shared folders", () => manifest("one", 'share = ["cache"]\n')],
  ["another manifest and an unsaved file", "it holds files that are not committed", (d) => { manifest("two"); write(d, "other.txt", "edited\n"); }],
  ["a lost .git link", "it is no checkout of its own", (d) => fs.rmSync(path.join(d, ".git"))],
  ["a folder that is gone", "its folder is gone", (d) => fs.renameSync(d, path.join(root, "moved-away"))],
];

describe("a deploy step on a held machine", () => {
  test.each(CASES)("leaves a tree with %s as it is, says so, and takes the next name", async (_what, why, change) => {
    const next = land({ "app.txt": "two\n" });
    expect(await step(first)).toBe(tree());
    holdHost();
    change(tree());
    const before = shot(tree());
    expect(await step(next)).toBe(tree(2));
    expect(shot(tree())).toEqual(before);
    expect(said).toEqual([`The deploy step left its kept tree deploy-web alone: ${why}.`]);
    // The next name is the step's own from now on, and used again.
    expect(await step(first)).toBe(tree(2));
    expect(shot(tree())).toEqual(before);
    expect(fs.existsSync(tree(3))).toBe(false);
  });

  test("a checkout behind the commit sends from a tree of the step's own where an earlier version left one without a record", async () => {
    // As a version that kept no record of the commit leaves it: set up, listed as a workspace, at an older commit.
    const older = land({ "app.txt": "two\n" });
    await step(older);
    fs.rmSync(beside("deploy-web.head"));
    holdHost();
    const before = shot(tree());
    const mark = fs.readFileSync(beside("deploy-web.setup"), "utf8");
    const send = async (sha: string) => {
      const at = await stepCheckout(repo, sha, "scripts/send.sh $sha", { target: "web", log: (line) => said.push(line), wait: () => {} });
      if ("error" in at) throw new Error(at.error);
      expect(at.cwd).toBe(tree(2));
      expect(at.said).toBe(`This checkout (at ${first.slice(0, 7)}) is behind ${sha.slice(0, 7)}: running from deploy-web-2, its worktree at ${sha.slice(0, 7)}.`);
      expect(git(at.cwd, "rev-parse", "HEAD")).toBe(sha);
      await at.release();
      expect(shot(tree())).toEqual(before);
      expect(fs.readFileSync(beside("deploy-web.setup"), "utf8")).toBe(mark);
    };
    await send(land({ "app.txt": "three\n" }));
    await send(land({ "app.txt": "four\n" }));
    const line = "The deploy step left its kept tree deploy-web alone: the deploy step has no record of it.\n";
    expect(said).toEqual([line, line]);
    expect(trees()).toEqual(["deploy-web", "deploy-web-2"]);
    expect(git(repo, "rev-parse", "HEAD")).toBe(first);
  });

  test("leaves a tree alone when git says anything on stderr, though its exit code and its output are clean", async () => {
    const next = land({ "app.txt": "two\n" });
    await step(first);
    holdHost();
    // Git warns that it cannot open the folder, and lists nothing.
    write(tree(), "closed/work.txt", "work\n");
    fs.chmodSync(path.join(tree(), "closed"), 0);
    expect(git(tree(), "status", "--porcelain", "--untracked-files=all")).toBe("");
    const before = shot(tree());
    expect(await step(next)).toBe(tree(2));
    expect(shot(tree())).toEqual(before);
    expect(said).toEqual(["The deploy step left its kept tree deploy-web alone: git gives no clear answer about it."]);
  });

  test("leaves a tree alone where the move would write over an ignored file", async () => {
    await step(first);
    holdHost();
    write(tree(), "notes.local", "mine\n");
    const before = shot(tree());
    const next = land({ "notes.local": "main's\n" });
    expect(await step(next)).toBe(tree(2));
    expect(shot(tree())).toEqual(before);
    expect(said).toEqual(["The deploy step left its kept tree deploy-web alone: git could not move it."]);
  });

  test("takes no name whose branch exists without a tree", async () => {
    holdHost();
    git(repo, "branch", "codecast/deploy-web");
    const next = land({ "app.txt": "two\n" });
    expect(await step(next)).toBe(tree(2));
    expect(git(repo, "rev-parse", "codecast/deploy-web")).toBe(first);
    expect(said).toEqual(["The deploy step left its kept tree deploy-web alone: its branch exists."]);
  });

  test("three clean deploys use one tree: ignored files stay, and the checkout's env files are copied over it again", async () => {
    holdHost();
    expect(await step(first)).toBe(tree());
    write(tree(), "notes.local", "mine\n");
    write(repo, ".env", "KEY=two\n");
    const second = land({ "app.txt": "two\n", "dir/new.txt": "new\n" });
    expect(await step(second)).toBe(tree());
    expect(fs.readFileSync(path.join(tree(), ".env"), "utf8")).toBe("KEY=two\n");
    const third = land({ "go.sum": "example.com/x v1.0.0 h1:abc=\n" });
    expect(await step(third)).toBe(tree());
    expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("mine\n");
    expect(git(tree(), "symbolic-ref", "HEAD")).toBe("refs/heads/codecast/deploy-web");
    expect(git(tree(), "status", "--porcelain")).toBe("");
    // Set up at the first commit and again for the changed setup input, not for the second one.
    expect(fs.readFileSync(path.join(tree(), ".codecast", "installs"), "utf8")).toBe("one\none\n");
    expect(trees()).toEqual(["deploy-web"]);
    expect(said).toEqual([]);
  });

  test("a changed manifest sets the same tree up again, once", async () => {
    holdHost();
    await step(first);
    write(tree(), "notes.local", "mine\n");
    manifest("two");
    const second = land({ "app.txt": "two\n" });
    expect(await step(second)).toBe(tree());
    expect(installs(tree())).toBe("one\ntwo\n");
    expect(await step(land({ "app.txt": "three\n" }))).toBe(tree());
    expect(installs(tree())).toBe("one\ntwo\n");
    expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("mine\n");
    expect(trees()).toEqual(["deploy-web"]);
    expect(said).toEqual([]);
  });

  test.each([
    ["a file", (d: string) => write(d, "notes.local", "mine\n")],
    ["a link that leads nowhere", (d: string) => fs.symlinkSync(path.join(root, "elsewhere"), path.join(d, "notes.local"))],
  ])("leaves a tree with %s where the manifest's copy list now writes", async (_what, put) => {
    holdHost();
    await step(first);
    put(tree());
    const there = () => { const p = path.join(tree(), "notes.local"); return fs.lstatSync(p).isSymbolicLink() ? fs.readlinkSync(p) : shot(tree()); };
    const before = there();
    copyList(".env", "notes.local");
    write(repo, "notes.local", "source\n");
    expect(git(tree(), "status", "--porcelain", "--untracked-files=all")).toBe("");
    const next = land({ "app.txt": "two\n" });
    expect(await step(next)).toBe(tree(2));
    expect(there()).toEqual(before);
    expect(git(tree(), "rev-parse", "HEAD")).toBe(first);
    expect(fs.existsSync(path.join(root, "elsewhere"))).toBe(false);
    expect(fs.readFileSync(path.join(tree(2), "notes.local"), "utf8")).toBe("source\n");
    expect(said).toEqual(["The deploy step left its kept tree deploy-web alone: it holds notes.local, which the workspace manifest now copies from the checkout."]);
    // Its own copy of the file is the step's to write again.
    write(repo, "notes.local", "newer\n");
    expect(await step(first)).toBe(tree(2));
    expect(fs.readFileSync(path.join(tree(2), "notes.local"), "utf8")).toBe("newer\n");
  });

  test("a file added to the copy list where the tree has none is copied into the same tree", async () => {
    holdHost();
    await step(first);
    copyList(".env", "notes.local");
    write(repo, "notes.local", "source\n");
    expect(await step(land({ "app.txt": "two\n" }))).toBe(tree());
    expect(fs.readFileSync(path.join(tree(), "notes.local"), "utf8")).toBe("source\n");
    expect(said).toEqual([]);
  });

  test("a changed setup that fails is run again by the next step", async () => {
    holdHost();
    await step(first);
    write(repo, ".codecast/workspace.toml", `[setup]\ncopy = [".env"]\ninstall = ["echo tried >> .codecast/installs; test -e ${path.join(root, "ready")}"]\n`);
    const next = land({ "app.txt": "two\n" });
    const got = await keptTree("web", (line) => said.push(line))(repo, next);
    expect(got.path).toBe(tree());
    await expect(got.setup()).rejects.toThrow();
    await got.release();
    expect(fs.existsSync(beside("deploy-web.setup"))).toBe(false);
    write(root, "ready", "");
    expect(await step(next)).toBe(tree());
    expect(installs(tree())).toBe("one\ntried\ntried\n");
    expect(fs.readFileSync(beside("deploy-web.setup"), "utf8").trim()).toBe(next);
    expect(said).toEqual([]);
  });

  test("a commit the step's own command made and did not push stays on its branch; one origin has is the step's", async () => {
    holdHost();
    const next = land({ "app.txt": "two\n" });
    await step(first, (d) => { git(d, "reset", "-q", "--hard", next); });
    expect(await step(first)).toBe(tree());
    let made = "";
    await step(next, (d) => { write(d, "other.txt", "by the step\n"); git(d, "commit", "-qam", "made by the step"); made = git(d, "rev-parse", "HEAD"); });
    expect(await step(next)).toBe(tree(2));
    expect(git(repo, "rev-parse", "codecast/deploy-web")).toBe(made);
  });

  test("two steps at once share no tree: the second waits for the name the first one took", async () => {
    const next = land({ "app.txt": "two\n" });
    await step(first);
    holdHost();
    write(tree(), "new.txt", "new\n");
    const one = await keptTree("web")(repo, next);
    let two: Awaited<ReturnType<ReturnType<typeof keptTree>>> | null = null;
    const waiting = keptTree("web")(repo, first).then((got) => { two = got; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(two).toBeNull();
    expect(git(one.path, "rev-parse", "HEAD")).toBe(next);
    await one.setup();
    await one.release();
    await waiting;
    expect(two!).toMatchObject({ path: tree(2) });
    expect(git(tree(2), "rev-parse", "HEAD")).toBe(first);
    await (two! as { release: () => Promise<void> }).release();
    expect(trees()).toEqual(["deploy-web", "deploy-web-2"]);
  });

  test("a list that names only the tree, or cannot be read, holds it too", async () => {
    const next = land({ "app.txt": "two\n" });
    await step(first);
    write(tree(), "new.txt", "new\n");
    const before = shot(tree());
    hold({ paths: [tree()] });
    expect(await step(next)).toBe(tree(2));
    write(path.join(root, "home"), "host-trees.json", "{ not json");
    expect(await step(first)).toBe(tree(2));
    expect(shot(tree())).toEqual(before);
  });
});

describe("a deploy step where the list does not cover the tree", () => {
  test.each(CASES)("uses the one name again after %s", async (_what, _why, change) => {
    const next = land({ "app.txt": "two\n" });
    await step(first);
    hold({ paths: [path.join(root, "somewhere-else")] });
    change(tree());
    expect(await step(next)).toBe(tree());
    expect(git(tree(), "status", "--porcelain")).toBe("");
    expect(trees().filter((n) => !n.startsWith("_trash-"))).toEqual(["deploy-web"]);
    expect(said).toEqual([]);
  });
});
