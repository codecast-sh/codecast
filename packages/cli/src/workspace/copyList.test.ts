import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { namedCopyEntries } from "./copyFiles.js";
import { keptTree } from "../deployAtCommit.js";
import { planRun } from "../run/client.js";
import { createWorktreeLegacy } from "../worktreeLegacy.js";
import { renderManifestToml } from "./cli.js";
import { readState } from "./contract.js";
import { detectProject } from "./detect.js";
import { ROOT_WORKSPACE_NAME, acquireRootCheckout, acquireWorkspace, healWorkspace } from "./lifecycle.js";
import { parseManifestText, readManifestFile } from "./manifest.js";
import { mergeManifests, resolveManifest } from "./resolver.js";

// What a project's copy list means. A written `copy = []` copies none; a missing key keeps detection. Repair reads the
// list the project names today, never the one a record saved. All contents here are invented.

const ORIGINAL_DIR = process.env.CODECAST_DIR;
const roots: string[] = [];
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const opts = { skipHooks: true, skipPool: true, noPorts: true, skipSetup: true };

function repo(files: Record<string, string>, untracked: Record<string, string> = {}): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-copylist-")));
  roots.push(root);
  process.env.CODECAST_DIR = `${root}-state`;
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "t");
  const write = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  write(".gitignore", ".env\n.env.local\nextra.txt\nkept.txt\n.codecast/workspaces/\n.codecast/worktrees/\n");
  write("README.md", "x\n");
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "init");
  for (const [rel, text] of Object.entries(untracked)) write(rel, text);
  return root;
}
const setManifest = (root: string, text: string) => fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), text);
const has = (tree: string, rel: string) => fs.existsSync(path.join(tree, rel));

afterEach(() => {
  for (const r of roots.splice(0)) {
    fs.rmSync(r, { recursive: true, force: true });
    fs.rmSync(`${r}-state`, { recursive: true, force: true });
  }
  if (ORIGINAL_DIR === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = ORIGINAL_DIR;
});

describe("a written empty list", () => {
  test("the parser keeps `copy = []` apart from a missing key", () => {
    expect(parseManifestText(`[setup]\ncopy = []\n`).setup.copyWritten).toBe(true);
    expect(parseManifestText(`[setup]\ninstall = ["true"]\n`).setup.copyWritten).toBeUndefined();
    expect(parseManifestText(``).setup.copyWritten).toBeUndefined();
  });

  test("copies none, while a missing key keeps detection; only copy changes meaning", () => {
    const detected = { ...detectProject(os.tmpdir()), setup: { copy: [".env"], share: [], install: ["bun install"], generate: [], migrate: [] } };
    const written = mergeManifests(detected, parseManifestText(`[setup]\ncopy = []\ninstall = []\n`));
    expect(written.setup.copy).toEqual([]);
    expect(written.setup.install).toEqual(["bun install"]);
    expect(mergeManifests(detected, parseManifestText(`[setup]\ninstall = []\n`)).setup.copy).toEqual([".env"]);
  });

  test("agent context files are still added to it, and a resolved manifest carries no marker a saved record lacks", () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n` }, { ".env": "A=1\n", "CLAUDE.local.md": "notes\n" });
    const m = resolveManifest(root);
    expect(m.setup.copy).toEqual(["CLAUDE.local.md"]);
    expect(Object.keys(m.setup).sort()).toEqual(["copy", "generate", "install", "migrate", "share"]);
  });

  test("acquire copies none of the detected files", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n` }, { ".env": "A=1\n" });
    const ws = (await acquireWorkspace(root, "w1", opts)).workspace;
    expect(has(ws.path, ".env")).toBe(false);
  });

  test("cast run lists no file as left unsent", () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n` }, { ".env": "A=1\n" });
    expect(planRun(root, ["true"]).notSent).toEqual([]);
  });

  test("cast ws init leaves the key out when detection finds nothing, so detection stays on", () => {
    const root = repo({});
    const text = renderManifestToml(mergeManifests(detectProject(root), null));
    expect(text).not.toMatch(/^copy\s*=/m);
    expect(parseManifestText(text).setup.copyWritten).toBeUndefined();
  });

  test("a cloud start's named entries do not fall through to .wt-setup-files", () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n`, ".wt-setup-files": ".env\n" }, { ".env": "A=1\n" });
    expect(namedCopyEntries(root)).toEqual([]);
    setManifest(root, `[setup]\ninstall = ["true"]\n`);
    expect(namedCopyEntries(root)).toEqual([".env"]);
  });

  test("the daemon's fallback copies nothing when the manifest cannot be read, logging the file and not its contents", async () => {
    for (const bad of [`[setup]\ncopy = [".env"]\nINVENTED_MARKER = "zq9"\n[setup\n`, `[setup]\nINVENTED_MARKER = ["zq9"]\n`]) {
      const root = repo({ ".codecast/workspace.toml": bad, ".wt-setup-files": "extra.txt\n" }, { ".env": "A=1\n", "extra.txt": "x\n" });
      const logged: string[] = [];
      const r = await createWorktreeLegacy(root, "legacy", (l) => logged.push(l));
      if ("error" in r) throw new Error(r.error);
      expect(has(r.worktreePath, ".env")).toBe(false);
      expect(has(r.worktreePath, "extra.txt")).toBe(false);
      expect(logged.join("\n")).toContain(path.join(root, ".codecast/workspace.toml"));
      expect(logged.join("\n")).not.toContain("zq9");
      expect(logged.join("\n")).not.toContain("INVENTED_MARKER");
    }
  });

  test("the daemon's fallback copies nothing when a folder sits at the manifest's path", async () => {
    const root = repo({ ".wt-setup-files": "extra.txt\n" }, { ".env": "A=1\n", "extra.txt": "x\n" });
    fs.mkdirSync(path.join(root, ".codecast/workspace.toml"), { recursive: true });
    const logged: string[] = [];
    const r = await createWorktreeLegacy(root, "legacy", (l) => logged.push(l));
    if ("error" in r) throw new Error(r.error);
    expect(has(r.worktreePath, ".env")).toBe(false);
    expect(has(r.worktreePath, "extra.txt")).toBe(false);
    expect(logged.join("\n")).toContain(path.join(root, ".codecast/workspace.toml"));
  });

  test("the daemon's fallback copies a written list whatever its length, and neither .wt-setup-files nor .env", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = ["kept.txt"]\n`, ".wt-setup-files": "extra.txt\n" }, { ".env": "A=1\n", "extra.txt": "x\n", "kept.txt": "k\n" });
    const r = await createWorktreeLegacy(root, "legacy", () => {});
    if ("error" in r) throw new Error(r.error);
    expect(fs.readFileSync(path.join(r.worktreePath, "kept.txt"), "utf-8")).toBe("k\n");
    expect(has(r.worktreePath, ".env")).toBe(false);
    expect(has(r.worktreePath, "extra.txt")).toBe(false);
  });

  test("a manifest that is there but cannot be reached reads as unreadable, never as missing", () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n` });
    const file = path.join(root, ".codecast/workspace.toml");
    expect(readManifestFile(file).kind).toBe("read");
    expect(readManifestFile(path.join(root, "none.toml")).kind).toBe("missing");
    fs.chmodSync(path.join(root, ".codecast"), 0o000);
    try {
      if (process.getuid?.() !== 0) expect(readManifestFile(file).kind).toBe("unreadable");
    } finally {
      fs.chmodSync(path.join(root, ".codecast"), 0o755);
    }
    fs.chmodSync(file, 0o000);
    try {
      if (process.getuid?.() !== 0) expect(readManifestFile(file).kind).toBe("unreadable");
    } finally {
      fs.chmodSync(file, 0o644);
    }
  });

  test("the daemon's fallback copies neither .wt-setup-files nor .env", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = []\n`, ".wt-setup-files": "extra.txt\n" }, { ".env": "A=1\n", "extra.txt": "x\n" });
    const r = await createWorktreeLegacy(root, "legacy", () => {});
    if ("error" in r) throw new Error(r.error);
    expect(has(r.worktreePath, ".env")).toBe(false);
    expect(has(r.worktreePath, "extra.txt")).toBe(false);
  });

  test("a kept deploy tree is reused while the setup is unchanged, and made again once the project writes copy = []", async () => {
    const root = repo({}, { ".env": "A=1\n" });
    const sha = git(root, "rev-parse", "HEAD");
    const first = await keptTree("web")(root, sha);
    fs.writeFileSync(path.join(first.path, "kept.txt"), "mark\n");
    await first.release();
    const again = await keptTree("web")(root, sha);
    expect(has(again.path, "kept.txt")).toBe(true);
    expect(has(again.path, ".env")).toBe(true);
    await again.release();
    fs.mkdirSync(path.join(root, ".codecast"), { recursive: true });
    setManifest(root, `[setup]\ncopy = []\n`);
    const third = await keptTree("web")(root, sha);
    expect(has(third.path, "kept.txt")).toBe(false);
    expect(has(third.path, ".env")).toBe(false);
    await third.release();
  });
});

describe("repair", () => {
  test("copies the list the project names today; the saved record keeps its list; nothing already there is removed", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env", "extra.txt"]\n` }, { ".env": "A=1\n", "extra.txt": "x\n", "kept.txt": "k\n" });
    const ws = (await acquireWorkspace(root, "w1", opts)).workspace;
    fs.writeFileSync(path.join(ws.path, "kept.txt"), "own\n");
    fs.rmSync(path.join(ws.path, "extra.txt"));
    fs.rmSync(path.join(ws.path, ".env"));
    setManifest(root, `[setup]\ncopy = [".env", "kept.txt"]\n`);
    await healWorkspace(root, "w1", { onNotice: () => {} });
    expect(has(ws.path, "extra.txt")).toBe(false);
    expect(fs.readFileSync(path.join(ws.path, ".env"), "utf-8")).toBe("A=1\n");
    expect(fs.readFileSync(path.join(ws.path, "kept.txt"), "utf-8")).toBe("own\n");
    expect(readState(root, "w1")!.manifest.setup.copy).toEqual([".env", "extra.txt"]);
  });

  test("an unreadable manifest copies nothing, says so naming the file and not its contents, and the repair goes on", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env"]\n` }, { ".env": "A=1\n" });
    const ws = (await acquireWorkspace(root, "w1", opts)).workspace;
    fs.rmSync(path.join(ws.path, ".env"));
    setManifest(root, `[setup]\ncopy = [".env"]\nINVENTED_MARKER = "zq9"\n[setup\n`);
    const said: string[] = [];
    const healed = await healWorkspace(root, "w1", { onNotice: (l) => said.push(l) });
    expect(healed.state).toBe("ready");
    expect(has(ws.path, ".env")).toBe(false);
    expect(said.join("\n")).toContain(path.join(root, ".codecast/workspace.toml"));
    expect(said.join("\n")).not.toContain("zq9");
    expect(said.join("\n")).not.toContain("INVENTED_MARKER");
  });

  test("a manifest path that cannot be opened (a folder there) copies nothing, says so, and the repair goes on", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env"]\n` }, { ".env": "A=1\n" });
    const ws = (await acquireWorkspace(root, "w1", opts)).workspace;
    fs.rmSync(path.join(ws.path, ".env"));
    fs.rmSync(path.join(root, ".codecast/workspace.toml"));
    fs.mkdirSync(path.join(root, ".codecast/workspace.toml"));
    const said: string[] = [];
    const healed = await healWorkspace(root, "w1", { onNotice: (l) => said.push(l) });
    expect(healed.state).toBe("ready");
    expect(has(ws.path, ".env")).toBe(false);
    expect(said.join("\n")).toContain(path.join(root, ".codecast/workspace.toml"));
  });

  test("a worktree whose saved input root is gone copies nothing, says the folder is gone, and the repair goes on", async () => {
    const root = repo({}, { ".env": "ROOT=1\n" });
    const input = `${root}-state/inputs`;
    fs.mkdirSync(path.join(input, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup]\ncopy = [".env"]\n`);
    fs.writeFileSync(path.join(input, ".env"), "INPUT=1\n");
    const ws = (await acquireWorkspace(root, "w1", { ...opts, inputRoot: input })).workspace;
    fs.rmSync(path.join(ws.path, ".env"));
    fs.rmSync(input, { recursive: true });
    const said: string[] = [];
    const healed = await healWorkspace(root, "w1", { onNotice: (l) => said.push(l) });
    expect(healed.state).toBe("ready");
    expect(has(ws.path, ".env")).toBe(false);
    expect(said.join("\n")).toContain(`${input} is gone`);
  });

  test("the main checkout's record whose saved input root is gone keeps its files, says so, and the repair goes on", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env"]\n` }, { ".env": "ROOT=1\n" });
    const input = `${root}-state/inputs`;
    fs.mkdirSync(path.join(input, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup]\ncopy = [".env"]\n`);
    fs.writeFileSync(path.join(input, ".env"), "INPUT=1\n");
    await acquireRootCheckout(root, { inputRoot: input, skipSetup: true });
    fs.rmSync(input, { recursive: true });
    const said: string[] = [];
    const healed = await healWorkspace(root, ROOT_WORKSPACE_NAME, { onNotice: (l) => said.push(l) });
    expect(healed.state).toBe("ready");
    expect(fs.readFileSync(path.join(root, ".env"), "utf-8")).toBe("INPUT=1\n");
    expect(said.join("\n")).toContain(`${input} is gone`);
  });

  test("an error nobody expected while the list is worked out leaves the record as it was", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env"]\n` }, { ".env": "A=1\n" });
    await acquireWorkspace(root, "w1", opts);
    fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), `[setup\n`);
    const record = fs.readFileSync(path.join(root, ".codecast/workspaces/w1/state.json"), "utf-8");
    await expect(healWorkspace(root, "w1", { onNotice: () => { throw new Error("unexpected"); } })).rejects.toThrow("unexpected");
    expect(fs.readFileSync(path.join(root, ".codecast/workspaces/w1/state.json"), "utf-8")).toBe(record);
  });

  test("the main checkout's record reads its saved input root as it is today, not the list it saved", async () => {
    const root = repo({ ".codecast/workspace.toml": `[setup]\ncopy = [".env"]\n` }, { ".env": "ROOT=1\n" });
    const input = `${root}-state/inputs`;
    fs.mkdirSync(path.join(input, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup]\ncopy = [".env"]\n`);
    fs.writeFileSync(path.join(input, ".env"), "INPUT=1\n");
    await acquireRootCheckout(root, { inputRoot: input, skipSetup: true });
    expect(fs.readFileSync(path.join(root, ".env"), "utf-8")).toBe("INPUT=1\n");
    // Readable: the root's copy is overwritten from the input, as today.
    fs.writeFileSync(path.join(input, ".env"), "INPUT2=1\n");
    await healWorkspace(root, ROOT_WORKSPACE_NAME, { onNotice: () => {} });
    expect(fs.readFileSync(path.join(root, ".env"), "utf-8")).toBe("INPUT2=1\n");
    // Unreadable today: nothing is copied though the saved list names .env, and the person is told.
    fs.writeFileSync(path.join(input, ".codecast/workspace.toml"), `[setup\n`);
    fs.writeFileSync(path.join(input, ".env"), "INPUT3=1\n");
    const said: string[] = [];
    await healWorkspace(root, ROOT_WORKSPACE_NAME, { onNotice: (l) => said.push(l) });
    expect(fs.readFileSync(path.join(root, ".env"), "utf-8")).toBe("INPUT2=1\n");
    expect(said.join("\n")).toContain(path.join(input, ".codecast/workspace.toml"));
  });
});
