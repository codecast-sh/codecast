/** A checkout's own install never writes through a link into the checkout that owns the packages (ct-118378). */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { acquireWorkspace, healWorkspace } from "./lifecycle.js";
import { reinstallWorkspace } from "./reinstall.js";
import { resolveManifest } from "./resolver.js";
import { installFills } from "./share.js";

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

describe("which directories an install fills", () => {
  test("by the tool it runs, or by naming the directory", () => {
    expect(installFills(["pnpm install --frozen-lockfile"], "node_modules")).toBe(true);
    expect(installFills(["uv sync"], ".venv")).toBe(true);
    expect(installFills(["python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"], ".venv")).toBe(true);
    // pip installs into whichever Python runs it, never the repo's .venv.
    expect(installFills(["pip install -r requirements.txt"], ".venv")).toBe(false);
    expect(installFills(["uv sync"], "node_modules")).toBe(false);
    expect(installFills(["true"], "node_modules")).toBe(false);
  });
});

describe("the resolved share list follows the install that will run", () => {
  const share = () => resolveManifest(repo).setup.share;

  test("a detected install", () => {
    npmPackage();
    expect(share()).toEqual([".venv"]);
  });

  test("the project's own install, a no-op one, and an explicit share", () => {
    write("requirements.txt", "");
    expect(share()).toEqual(["node_modules", ".venv"]);
    write(".codecast/workspace.toml", '[setup]\ninstall = ["uv pip install --python .venv/bin/python -r requirements.txt"]\n');
    expect(share()).toEqual(["node_modules"]);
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

  test("and a link the project asks for stays, though its workspace.toml is untracked", async () => {
    npmPackage();
    commit();
    write(".codecast/workspace.toml", '[setup]\nshare = ["node_modules"]\ninstall = ["test -d node_modules/dep # npm"]\n');
    const { workspace } = await acquireWorkspace(repo, "asked", opts);
    expect(isLink(path.join(workspace.path, "node_modules"))).toBe(true);
    expect(dep()).toBe(true);
  });
});
