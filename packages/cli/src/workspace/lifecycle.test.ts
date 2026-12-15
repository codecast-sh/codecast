import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireRootCheckout,
  acquireWorkspace,
  healWorkspace,
  listWorkspaces,
  readWorkspaceState,
  releaseWorkspace,
  ROOT_WORKSPACE_NAME,
  startWorkspaceBrowser,
  stopAllWorkspaceBrowsers,
  stopWorkspaceBrowser,
  validateWorkspace,
} from "./lifecycle.js";
import { readState, setState } from "./contract.js";
import { useTempGitRepo } from "../test-helpers/tempGitRepo.js";

const repo = useTempGitRepo("ws-lifecycle-");

describe("cast ws acquire --no-ports (CLI)", () => {
  test("takes no port and status says so", async () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      "[ports.web]\nbase = 41500\nrange = 100\n",
    );
    const cast = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, "-e", `
        import { Command } from "commander";
        import { registerWorkspaceCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
        process.chdir(${JSON.stringify(repo.root)});
        const program = new Command();
        registerWorkspaceCommand(program);
        await program.parseAsync(["bun", "cast", "workspace", ...${JSON.stringify(args)}]);
      `], { stdout: "pipe", stderr: "pipe", env: process.env });
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
      ]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      return stdout;
    };
    expect(await cast("acquire", "worker", "--no-ports", "--skip-setup", "--skip-hooks", "--skip-pool"))
      .toContain("ports:   none (--no-ports)");
    expect(await cast("status", "worker")).toContain("ports:   none (--no-ports)");
    expect(await cast("acquire", "server", "--skip-setup", "--skip-hooks", "--skip-pool"))
      .toContain("ports:   web=41500");
    // A plain acquire of a portless workspace asks for ports again, and gets them.
    expect(await cast("acquire", "worker", "--skip-setup", "--skip-hooks", "--skip-pool"))
      .toContain("ports:   web=41600");
  }, 20000);
});

describe("acquireWorkspace — minimal repo (no manifest, no package.json)", () => {
  test("cloud setup and heal keep a private dependency cache", async () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".codecast/workspace.toml"), `
[setup]
install = ["printf '%s|%s' \\\"$BUN_INSTALL_GLOBAL_STORE\\\" \\\"$BUN_INSTALL_CACHE_DIR\\\" > dependency-env"]
`);
    const previous = process.env.CODECAST_CLOUD_WORKSPACE;
    try {
      process.env.CODECAST_CLOUD_WORKSPACE = "1";
      const { workspace } = await acquireWorkspace(repo.root, "cloud-private", { skipPool: true });
      delete process.env.CODECAST_CLOUD_WORKSPACE;
      const expected = `0|${path.join(repo.root, ".codecast/workspaces/cloud-private/bun-cache")}`;
      expect(fs.readFileSync(path.join(workspace.path, "dependency-env"), "utf8")).toBe(expected);
      fs.unlinkSync(path.join(workspace.path, "dependency-env"));
      await healWorkspace(repo.root, "cloud-private");
      expect(fs.readFileSync(path.join(workspace.path, "dependency-env"), "utf8")).toBe(expected);
      await releaseWorkspace(repo.root, "cloud-private");
      expect(fs.existsSync(path.dirname(workspace.env.BUN_INSTALL_CACHE_DIR!))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.CODECAST_CLOUD_WORKSPACE;
      else process.env.CODECAST_CLOUD_WORKSPACE = previous;
    }
  });

  test("creates worktree, no install needed, persists ready state", async () => {
    const r = await acquireWorkspace(repo.root, "feat-1");
    expect(r.created).toBe(true);
    expect(r.workspace.contract?.checks.filter((check) => !check.ok)).toEqual([]);
    expect(r.workspace.state).toBe("ready");
    expect(r.workspace.branch).toBe("codecast/feat-1");
    expect(fs.existsSync(r.workspace.path)).toBe(true);
    // No install commands → deps-installed check is auto-pass.
    expect(r.workspace.contract?.ok).toBe(true);

    const persisted = readState(repo.root, "feat-1");
    expect(persisted?.state).toBe("ready");
  });

  test("acquire again with same name attaches to existing (created=false)", async () => {
    await acquireWorkspace(repo.root, "feat-1");
    const r2 = await acquireWorkspace(repo.root, "feat-1");
    expect(r2.created).toBe(false);
    expect(r2.workspace.state).toBe("ready");
  });
});

describe("acquireWorkspace — with manifest, ports, and after-create hook", () => {
  test("runs full pipeline: copy + setup + hook + contract", async () => {
    // Set up a manifest + a thing to copy + a hook.
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.mkdirSync(path.join(repo.root, ".codecast/hooks"), { recursive: true });

    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      `
[setup]
copy = [".env"]
install = ["echo INSTALL > install-ran.txt"]

[ports.web]
base = 39500
range = 100

[env]
NODE_ENV = "test"
`,
    );
    fs.writeFileSync(path.join(repo.root, ".env"), "FROM_MAIN=1\n");
    fs.writeFileSync(
      path.join(repo.root, ".codecast/hooks/after-create.sh"),
      `#!/usr/bin/env bash\necho "$CODECAST_WORKTREE_NAME $PORT_WEB" > hook-out.txt\n`,
    );

    const r = await acquireWorkspace(repo.root, "feat-full");
    expect(r.created).toBe(true);
    expect(r.workspace.state).toBe("ready");
    // The allocator skips a slot whose port is busy, and 39500 sits in Linux's
    // ephemeral range, so the test asserts the slot it picked, not slot 0.
    const webPort = 39500 + r.workspace.resourceIndex * 100;
    expect(r.workspace.ports.web).toBe(webPort);

    // Copy happened
    expect(fs.readFileSync(path.join(r.workspace.path, ".env"), "utf-8")).toContain(
      "FROM_MAIN=1",
    );
    // Install happened (in worktree CWD)
    expect(
      fs.readFileSync(path.join(r.workspace.path, "install-ran.txt"), "utf-8").trim(),
    ).toBe("INSTALL");
    // Hook happened with env injection
    expect(
      fs.readFileSync(path.join(r.workspace.path, "hook-out.txt"), "utf-8").trim(),
    ).toBe(`feat-full ${webPort}`);
  });

});

describe("healWorkspace", () => {
  test("re-runs setup on a broken workspace", async () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      `[setup]\ninstall = ["touch healed.txt"]\n`,
    );
    await acquireWorkspace(repo.root, "feat-heal");
    const wsPath = readState(repo.root, "feat-heal")!.path;
    // Simulate breakage: delete the install marker file.
    fs.rmSync(path.join(wsPath, "healed.txt"));

    const healed = await healWorkspace(repo.root, "feat-heal");
    expect(healed.state).toBe("ready");
    expect(fs.existsSync(path.join(wsPath, "healed.txt"))).toBe(true);
  });

  test("healing a non-existent workspace throws", async () => {
    await expect(healWorkspace(repo.root, "missing")).rejects.toThrow(/not found/);
  });
});

describe("validateWorkspace", () => {
  test("happy path returns ok=true contract result", async () => {
    await acquireWorkspace(repo.root, "feat-v");
    const r = await validateWorkspace(repo.root, "feat-v");
    expect(r.ok).toBe(true);
  });

  test("unknown workspace throws", async () => {
    await expect(validateWorkspace(repo.root, "missing")).rejects.toThrow(/not found/);
  });
});

describe("listWorkspaces", () => {
  test("returns all tracked workspaces", async () => {
    await acquireWorkspace(repo.root, "a");
    await acquireWorkspace(repo.root, "b");
    const all = listWorkspaces(repo.root).map((w) => w.name).sort();
    expect(all).toEqual(["a", "b"]);
  });

  test("empty repo → empty list", () => {
    expect(listWorkspaces(repo.root)).toEqual([]);
  });
});

// A workspace's Chrome starts only on demand and stops with the station or
// the run (ct-98941). A stand-in binds the CDP port and sleeps, so these rules
// are tested without launching a real browser.
describe("workspace browser: on demand only", () => {
  let savedChromium: string | undefined;
  const cdpBase = 38700;
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const manifest = (enabled: boolean) => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".codecast/workspace.toml"), `[browser]\nenabled = ${enabled}\n\n[browser.cdp_port]\nbase = ${cdpBase}\nrange = 100\n`);
    execSync("git add . && git commit -q -m manifest", { cwd: repo.root });
  };
  const opts = { skipSetup: true, skipHooks: true, skipPool: true };

  beforeEach(() => {
    savedChromium = process.env.CODECAST_CHROMIUM;
    const fake = path.join(repo.root, "fake-chrome");
    fs.writeFileSync(fake, `#!${process.execPath}
const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))!.split("=")[1]);
Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
setInterval(() => {}, 1 << 30);
`, { mode: 0o755 });
    process.env.CODECAST_CHROMIUM = fake;
  });
  afterEach(() => {
    if (savedChromium === undefined) delete process.env.CODECAST_CHROMIUM; else process.env.CODECAST_CHROMIUM = savedChromium;
  });

  test("acquire and heal start no browser, even with [browser] enabled", async () => {
    manifest(true);
    const r = await acquireWorkspace(repo.root, "feat", opts);
    expect(r.workspace.state).toBe("ready");
    expect(r.workspace.chrome).toBeUndefined();
    expect(r.workspace.env.CDP_PORT).toBeUndefined();
    const healed = await healWorkspace(repo.root, "feat");
    expect(healed.chrome).toBeUndefined();
    expect(readState(repo.root, "feat")?.chrome).toBeUndefined();
  });

  test("a start runs one, records its port, and a second start reuses it; a stop ends it and clears the record", async () => {
    manifest(true);
    await acquireWorkspace(repo.root, "feat", opts);
    const chrome = await startWorkspaceBrowser(repo.root, "feat");
    expect(chrome.cdpPort).toBe(cdpBase);
    expect(alive(chrome.pid)).toBe(true);
    expect(readState(repo.root, "feat")?.env.CDP_PORT).toBe(String(cdpBase));
    expect(readState(repo.root, "feat")?.env.CODECAST_CDP_PORT).toBeUndefined();
    expect((await startWorkspaceBrowser(repo.root, "feat")).pid).toBe(chrome.pid);

    expect(await stopWorkspaceBrowser(repo.root, "feat")).toBe(true);
    expect(alive(chrome.pid)).toBe(false);
    const after = readState(repo.root, "feat")!;
    expect(after.chrome).toBeUndefined();
    expect(after.env.CDP_PORT).toBeUndefined();
    expect(await stopWorkspaceBrowser(repo.root, "feat")).toBe(false);
  }, 20000);

  test("a project that has not enabled one is refused, naming the setting", async () => {
    await acquireWorkspace(repo.root, "plain", opts);
    await expect(startWorkspaceBrowser(repo.root, "plain")).rejects.toThrow("[browser] enabled = true");
    expect(readState(repo.root, "plain")?.chrome).toBeUndefined();
  });

  test("a Chrome that will not start throws and leaves no record", async () => {
    manifest(true);
    await acquireWorkspace(repo.root, "feat", opts);
    const broken = path.join(repo.root, "not-chrome");
    fs.writeFileSync(broken, "not a program", { mode: 0o644 });
    process.env.CODECAST_CHROMIUM = broken;
    await expect(startWorkspaceBrowser(repo.root, "feat")).rejects.toThrow();
    expect(readState(repo.root, "feat")?.chrome).toBeUndefined();
  });

  test("release stops a running one", async () => {
    manifest(true);
    await acquireWorkspace(repo.root, "feat", opts);
    const chrome = await startWorkspaceBrowser(repo.root, "feat");
    await releaseWorkspace(repo.root, "feat");
    expect(alive(chrome.pid)).toBe(false);
  }, 20000);

  test("stop --all ends every running one and names them", async () => {
    manifest(true);
    await acquireWorkspace(repo.root, "a", opts);
    await acquireWorkspace(repo.root, "b", opts);
    await acquireWorkspace(repo.root, "c", opts);
    const a = await startWorkspaceBrowser(repo.root, "a");
    const b = await startWorkspaceBrowser(repo.root, "b");
    expect((await stopAllWorkspaceBrowsers(repo.root)).sort()).toEqual(["a", "b"]);
    expect(alive(a.pid) || alive(b.pid)).toBe(false);
  }, 20000);

  test("rebuilding a broken workspace stops the browser its old record ran", async () => {
    manifest(true);
    await acquireWorkspace(repo.root, "feat", opts);
    const chrome = await startWorkspaceBrowser(repo.root, "feat");
    setState(repo.root, "feat", "broken");
    const r = await acquireWorkspace(repo.root, "feat", opts);
    expect(r.workspace.chrome).toBeUndefined();
    expect(alive(chrome.pid)).toBe(false);
  }, 20000);
});

describe("acquireWorkspace + warm pool integration", () => {
  test("pre-warmed slot is consumed by acquireWorkspace fast path", async () => {
    const { maintainPool, waitForReadySlot } = await import("./pool/manager.js");

    // Pre-warm one slot
    await maintainPool(repo.root, 1);
    const ready = await waitForReadySlot(repo.root, { timeoutMs: 15000, pollMs: 100 });
    expect(ready).not.toBeNull();

    // Acquire — should claim from pool, returning fast
    const start = Date.now();
    const r = await acquireWorkspace(repo.root, "feat-from-pool");
    const elapsed = Date.now() - start;

    expect(r.workspace.state).toBe("ready");
    expect(r.workspace.name).toBe("feat-from-pool");
    expect(r.workspace.branch).toBe("codecast/feat-from-pool");

    // Pool-fed acquires should be fast — usually under 500ms since no
    // git worktree add + setup run. (Real codecast bun install takes ~3s.)
    // We assert generously to avoid CI flakiness.
    expect(elapsed).toBeLessThan(3000);

    // The renamed workspace exists in state.
    const list = listWorkspaces(repo.root);
    expect(list.map((w) => w.name)).toContain("feat-from-pool");
  }, 30000);

  test("acquire with skipPool=true bypasses pool even when slot is ready", async () => {
    const { maintainPool, waitForReadySlot } = await import("./pool/manager.js");
    await maintainPool(repo.root, 1);
    await waitForReadySlot(repo.root, { timeoutMs: 15000, pollMs: 100 });

    const r = await acquireWorkspace(repo.root, "fresh-feat", { skipPool: true });
    expect(r.workspace.name).toBe("fresh-feat");
    // Pool slot still ready since we didn't claim it.
    const { readPoolState } = await import("./pool/state.js");
    const ps = readPoolState(repo.root)!;
    expect(ps.slots.some((s) => s.state === "ready")).toBe(true);
  }, 30000);
});

describe("releaseWorkspace", () => {
  test("removes worktree + state, runs teardown commands", async () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      `
[setup]
install = ["true"]

[teardown]
run = ["touch ${repo.root}/tornDown.txt"]
`,
    );
    const r = await acquireWorkspace(repo.root, "feat-rel");
    const wsPath = r.workspace.path;
    expect(fs.existsSync(wsPath)).toBe(true);

    await releaseWorkspace(repo.root, "feat-rel");
    expect(fs.existsSync(wsPath)).toBe(false);
    expect(readState(repo.root, "feat-rel")).toBeNull();
    expect(fs.existsSync(path.join(repo.root, "tornDown.txt"))).toBe(true);
  });

  test("releasing an unknown workspace is a no-op (doesn't throw)", async () => {
    await releaseWorkspace(repo.root, "never-existed");
    // no throw
  });
});

describe("acquireRootCheckout — the main checkout as the shared-checkout workspace (ct-49428)", () => {
  const manifest = `
[setup]
copy = [".env"]
install = ["printf '%s|%s|%s' \\"$PORT_WEB\\" \\"$BUN_INSTALL_GLOBAL_STORE\\" \\"$CODECAST_CLOUD_WORKSPACE\\" > setup-env"]
[ports.web]
base = 45100
range = 100
`;
  const withManifest = () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".codecast/workspace.toml"), manifest);
    fs.writeFileSync(path.join(repo.root, ".gitignore"), ".env\nsetup-env\nhost-state/\n.codecast/workspaces/\n.codecast/worktrees/\n");
    execSync("git add . && git commit -q -m manifest", { cwd: repo.root });
  };

  test("state.path is the repo root, ports skip a worktree's reservation, the tracked manifest is untouched, a rerun keeps the index", async () => {
    withManifest();
    const tracked = fs.readFileSync(path.join(repo.root, ".codecast/workspace.toml"), "utf8");
    const wt = await acquireWorkspace(repo.root, "iso", { skipSetup: true, skipHooks: true, skipPool: true });
    const r = await acquireRootCheckout(repo.root, {});
    expect(r.created).toBe(true);
    expect(r.workspace.name).toBe(ROOT_WORKSPACE_NAME);
    expect(r.workspace.path).toBe(fs.realpathSync(repo.root));
    expect(r.workspace.state).toBe("ready");
    expect(r.workspace.ports.web).not.toBe(wt.workspace.ports.web);
    expect(r.workspace.env.CODECAST_CLOUD_WORKSPACE).toBeUndefined();
    expect(r.workspace.env.BUN_INSTALL_GLOBAL_STORE).toBeUndefined();
    expect(r.workspace.env.BUN_INSTALL_CACHE_DIR).toBeUndefined();
    // Setup saw the root's port and no CODECAST_CLOUD_WORKSPACE (the middle
    // field is whatever the test runner's own environment carries).
    expect(fs.readFileSync(path.join(repo.root, "setup-env"), "utf8")).toMatch(new RegExp(`^${r.workspace.ports.web}\\|[^|]*\\|$`));
    expect(fs.readFileSync(path.join(repo.root, ".codecast/workspace.toml"), "utf8")).toBe(tracked);
    const state = readState(repo.root, ROOT_WORKSPACE_NAME)!;
    expect(state.path).toBe(fs.realpathSync(repo.root));
    expect(state.branch).toBe("main");
    expect(state.manifest.backend).toBe("local");
    const again = await acquireRootCheckout(repo.root, { skipSetup: true });
    expect(again.created).toBe(false);
    expect(again.workspace.resourceIndex).toBe(r.workspace.resourceIndex);
    expect(again.workspace.ports).toEqual(r.workspace.ports);
    expect(listWorkspaces(repo.root).map((w) => w.name).sort()).toEqual(["iso", ROOT_WORKSPACE_NAME]);
  });

  test("an input snapshot's secret overwrites the root's copy; the manifest is read from it but never written into the root", async () => {
    withManifest();
    fs.writeFileSync(path.join(repo.root, ".env"), "host copy\n");
    const inputs = fs.mkdtempSync(path.join(os.tmpdir(), "ws-root-inputs-"));
    repo.extraRepos.push(inputs);
    fs.mkdirSync(path.join(inputs, ".codecast"));
    fs.writeFileSync(path.join(inputs, ".codecast/workspace.toml"), manifest.replace("[ports.web]", "[env]\nSNAP = \"one\"\n[ports.web]"));
    fs.writeFileSync(path.join(inputs, ".env"), "laptop copy\n");
    const before = fs.readFileSync(path.join(repo.root, ".codecast/workspace.toml"), "utf8");
    const r = await acquireRootCheckout(repo.root, { inputRoot: inputs, skipSetup: true });
    expect(fs.readFileSync(path.join(repo.root, ".env"), "utf8")).toBe("laptop copy\n");
    expect(fs.readFileSync(path.join(repo.root, ".codecast/workspace.toml"), "utf8")).toBe(before);
    expect(r.workspace.env.SNAP).toBe("one");
    expect(r.workspace.env.CODECAST_WORKSPACE_INPUT_ROOT).toBe(fs.realpathSync(inputs));
    expect(execSync("git status --porcelain", { cwd: repo.root, encoding: "utf8" })).toBe("");
  });

  test("branch follows HEAD across runs; validateWorkspace and heal pass after a branch switch", async () => {
    withManifest();
    await acquireRootCheckout(repo.root, { skipSetup: true });
    expect(readState(repo.root, ROOT_WORKSPACE_NAME)!.branch).toBe("main");
    execSync("git checkout -q -b codecast/cloud-abc123", { cwd: repo.root });
    expect((await validateWorkspace(repo.root, ROOT_WORKSPACE_NAME)).ok).toBe(true);
    // validate holds no lock, so it reads the live HEAD without rewriting the record.
    expect(readState(repo.root, ROOT_WORKSPACE_NAME)!.branch).toBe("main");
    // The read paths (`cast ws status`, `cast ws ls`) report the live HEAD, not the file.
    expect(readWorkspaceState(repo.root, ROOT_WORKSPACE_NAME)!.branch).toBe("codecast/cloud-abc123");
    expect(listWorkspaces(repo.root).find((w) => w.name === ROOT_WORKSPACE_NAME)!.branch).toBe("codecast/cloud-abc123");
    expect(readState(repo.root, ROOT_WORKSPACE_NAME)!.branch).toBe("main");
    execSync("git checkout -q -b codecast/cloud-def456", { cwd: repo.root });
    const r = await acquireRootCheckout(repo.root, { skipSetup: true });
    expect(r.workspace.branch).toBe("codecast/cloud-def456");
    expect(r.created).toBe(false);
    execSync("git checkout -q main", { cwd: repo.root });
    const healed = await healWorkspace(repo.root, ROOT_WORKSPACE_NAME);
    expect(healed.state).toBe("ready");
    expect(healed.branch).toBe("main");
  });

  test("acquireWorkspace refuses the reserved name; releaseWorkspace drops only the state dir and never the repo", async () => {
    withManifest();
    await expect(acquireWorkspace(repo.root, ROOT_WORKSPACE_NAME, { skipPool: true })).rejects.toThrow(/reserved for the main checkout/);
    const r = await acquireRootCheckout(repo.root, { skipSetup: true });
    expect(fs.existsSync(path.join(repo.root, ".codecast/workspaces", ROOT_WORKSPACE_NAME, "state.json"))).toBe(true);
    await releaseWorkspace(repo.root, ROOT_WORKSPACE_NAME);
    expect(fs.existsSync(path.join(repo.root, ".codecast/workspaces", ROOT_WORKSPACE_NAME))).toBe(false);
    expect(fs.existsSync(path.join(repo.root, ".git"))).toBe(true);
    expect(fs.existsSync(path.join(repo.root, "README.md"))).toBe(true);
    expect(fs.existsSync(path.join(repo.root, ".codecast/workspace.toml"))).toBe(true);
    // The freed ports are reusable by a worktree.
    const wt = await acquireWorkspace(repo.root, "after", { skipSetup: true, skipHooks: true, skipPool: true });
    expect(wt.workspace.ports.web).toBe(r.workspace.ports.web);
  });
});

describe("shared directories", () => {
  const opts = { skipSetup: true, skipHooks: true, skipPool: true };

  /** Commit a gitignore and install a dependency directory in the main checkout. */
  function installShared(): string {
    fs.writeFileSync(path.join(repo.root, ".gitignore"), "node_modules/\n");
    execSync("git add . && git commit -q -m ignore", { cwd: repo.root });
    const dep = path.join(repo.root, "node_modules", "dep");
    fs.mkdirSync(dep, { recursive: true });
    fs.writeFileSync(path.join(dep, "index.js"), "module.exports = 1;\n");
    return dep;
  }

  test("acquire links the detected directory, release unlinks it and spares the original", async () => {
    const dep = installShared();

    const r = await acquireWorkspace(repo.root, "shared", opts);
    expect(r.workspace.manifest.setup.share).toEqual(["node_modules"]);
    const link = path.join(r.workspace.path, "node_modules");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(path.join(repo.root, "node_modules")));

    await releaseWorkspace(repo.root, "shared");
    expect(fs.existsSync(r.workspace.path)).toBe(false);
    // The unlink ran before the removal: the install the link pointed at is
    // still there, and nothing followed the link out of the worktree.
    expect(fs.existsSync(dep)).toBe(true);
  });

  test("the manifest's list wins over detection", async () => {
    installShared();
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      '[setup]\nshare = ["missing_dir"]\n',
    );

    const r = await acquireWorkspace(repo.root, "declared", opts);
    expect(r.workspace.manifest.setup.share).toEqual(["missing_dir"]);
    expect(fs.existsSync(path.join(r.workspace.path, "node_modules"))).toBe(false);
  });

  test("a directory that is not gitignored is never linked", async () => {
    fs.mkdirSync(path.join(repo.root, "vendor"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, "vendor/lib.txt"), "tracked\n");
    execSync("git add . && git commit -q -m vendor", { cwd: repo.root });
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(
      path.join(repo.root, ".codecast/workspace.toml"),
      '[setup]\nshare = ["vendor"]\n',
    );

    const r = await acquireWorkspace(repo.root, "tracked", opts);
    // The checkout materialized its own copy; a link there would read as a diff.
    expect(fs.lstatSync(path.join(r.workspace.path, "vendor")).isSymbolicLink()).toBe(false);
  });
});
