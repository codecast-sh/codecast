/** A checkout's own setup never writes through a link into the checkout that owns the packages (ct-118378). */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace, healWorkspace } from "./lifecycle.js";
import { reinstallWorkspace } from "./reinstall.js";
import { resolveManifest } from "./resolver.js";
import { setupMayFill } from "./share.js";

setDefaultTimeout(60_000);

let repo: string;
let codecastDir: string | undefined;
const opts = { skipHooks: true, skipPool: true };
const isLink = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
  fs.writeFileSync(path.join(repo, rel), text);
};
const commit = () => execSync("git add . && git commit -q -m files", { cwd: repo });

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ws-share-install-")));
  codecastDir = process.env.CODECAST_DIR;
  process.env.CODECAST_DIR = path.join(repo, "host-state");
  execSync("git init -q -b main && git config user.email t@t.t && git config user.name t", { cwd: repo });
  write(".gitignore", "node_modules\n.venv\nhost-state/\n.codecast/worktrees/\n");
  write("node_modules/dep/index.js", "module.exports = 1;\n");
  write(".venv/kept", "");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  if (codecastDir === undefined) delete process.env.CODECAST_DIR;
  else process.env.CODECAST_DIR = codecastDir;
});

/** A package with no dependencies, so `npm ci` needs no network and empties the node_modules it finds. */
function npmPackage(): void {
  const pkg = { name: "app", version: "1.0.0" };
  write("package.json", JSON.stringify(pkg));
  write("package-lock.json", JSON.stringify({ ...pkg, lockfileVersion: 3, requires: true, packages: { "": pkg } }));
}

describe("which directories setup may fill", () => {
  const free = (command: string) => ["node_modules", ".venv", "venv", "vendor"].filter((rel) => !setupMayFill([command], rel));

  const ALL = ["node_modules", ".venv", "venv", "vendor"];

  test("none, for a command known to spare them all, but one it names", () => {
    for (const command of ["true", "cargo fetch", "go mod download"]) expect(free(command)).toEqual(ALL);
    expect(free("cargo fetch --manifest-path vendor/Cargo.toml")).toEqual(["node_modules", ".venv", "venv"]);
  });

  test("any of them, for a package install or a command it cannot read", () => {
    for (const command of ["npm ci", "pnpm install --frozen-lockfile", "uv sync", "bundle install", "bash setup.sh", "npx prisma generate", "true && npm ci", "pip install -r requirements.txt"]) expect(free(command)).toEqual([]);
  });

  test("one such command among known ones is enough", () => {
    expect(setupMayFill(["true", "npm ci"], "node_modules")).toBe(true);
    expect(setupMayFill([], "node_modules")).toBe(false);
  });
});

describe("the resolved share list follows the setup that will run", () => {
  const share = () => resolveManifest(repo).setup.share;

  test("a detected install", () => {
    npmPackage();
    expect(share()).toEqual([]);
  });

  test("the project's own install, a no-op one, and an explicit share", () => {
    write("requirements.txt", "");
    expect(share()).toEqual([]);
    write(".codecast/workspace.toml", '[setup]\ninstall = ["uv pip install --python .venv/bin/python -r requirements.txt"]\n');
    expect(share()).toEqual([]);
    npmPackage();
    write(".codecast/workspace.toml", '[setup]\ninstall = ["true"]\n');
    expect(share()).toEqual(["node_modules", ".venv"]);
    write(".codecast/workspace.toml", '[setup]\nshare = ["node_modules"]\n');
    expect(share()).toEqual(["node_modules"]);
  });
});

describe("the owning checkout keeps its packages", () => {
  const dep = () => fs.existsSync(path.join(repo, "node_modules/dep"));

  test("when a new checkout installs its own", async () => {
    npmPackage();
    commit();
    const { workspace } = await acquireWorkspace(repo, "fresh", opts);
    expect(workspace.manifest.setup.install).toEqual(["npm ci"]);
    expect(dep()).toBe(true);
    expect(isLink(path.join(workspace.path, "node_modules"))).toBe(false);
  });

  test.each([
    ["a script", 'install = ["bash setup.sh"]'],
    ["a later setup step", 'install = ["true"]\ngenerate = ["npm ci"]'],
  ])("when %s runs the install", async (_, setup) => {
    npmPackage();
    write("setup.sh", "npm ci\n");
    write(".codecast/workspace.toml", `[setup]\n${setup}\n`);
    commit();
    const { workspace } = await acquireWorkspace(repo, "hidden", opts);
    expect(dep()).toBe(true);
    // The same for a link the tree already holds.
    const at = path.join(workspace.path, "node_modules");
    fs.rmSync(at, { recursive: true, force: true });
    fs.symlinkSync(path.join(repo, "node_modules"), at);
    await healWorkspace(repo, "hidden");
    expect(dep()).toBe(true);
    expect(isLink(at)).toBe(false);
  });

  test("when a checkout that still holds an old link installs again or is healed", async () => {
    npmPackage();
    commit();
    const { workspace } = await acquireWorkspace(repo, "old", { ...opts, skipSetup: true });
    const at = path.join(workspace.path, "node_modules");
    for (const install of [() => reinstallWorkspace(workspace.path), () => healWorkspace(repo, "old")]) {
      fs.rmSync(at, { recursive: true, force: true });
      fs.symlinkSync(path.join(repo, "node_modules"), at);
      await install();
      expect(dep()).toBe(true);
      expect(isLink(at)).toBe(false);
    }
  });

  test("when the install runs a project script that writes another shared directory", async () => {
    npmPackage();
    write("package.json", JSON.stringify({ name: "app", version: "1.0.0", scripts: { postinstall: "rm -rf .venv/*" } }));
    commit();
    await acquireWorkspace(repo, "script", opts);
    expect(fs.existsSync(path.join(repo, ".venv/kept"))).toBe(true);
  });

  test("when pip runs the project's own build, and the checkout is sound without a .venv", async () => {
    write("pyproject.toml", "");
    commit();
    // Stands in for a build backend that installs a frontend: pip runs it in the tree.
    // Setup runs in a login shell, so a HOME of the test's own puts it first on PATH.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ws-share-pip-"));
    fs.writeFileSync(path.join(home, ".bash_profile"), `export PATH="${home}:$PATH"\n`);
    fs.writeFileSync(path.join(home, "pip"), "#!/bin/sh\nrm -rf node_modules/*\ntouch built\n", { mode: 0o755 });
    const HOME = process.env.HOME;
    process.env.HOME = home;
    try {
      const { workspace } = await acquireWorkspace(repo, "pip", opts);
      expect(workspace.manifest.setup.install).toEqual(["pip install -e ."]);
      expect(fs.existsSync(path.join(workspace.path, "built"))).toBe(true);
      expect(dep()).toBe(true);
      expect(workspace.contract).toMatchObject({ ok: true });
    } finally {
      if (HOME === undefined) delete process.env.HOME;
      else process.env.HOME = HOME;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test.each(["node_modules", "./node_modules"])("and a link the project asks for as %s stays, though its workspace.toml is untracked", async (entry) => {
    npmPackage();
    commit();
    write(".codecast/workspace.toml", `[setup]\nshare = ["${entry}"]\ninstall = ["test -d node_modules/dep"]\n`);
    const { workspace } = await acquireWorkspace(repo, "asked", opts);
    expect(isLink(path.join(workspace.path, "node_modules"))).toBe(true);
    expect(dep()).toBe(true);
  });
});
