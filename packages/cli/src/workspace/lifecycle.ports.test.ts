// A workspace's port slots given up and taken back (ct-101923): the change runs' trees that held every slot of a
// laptop on Nov 26, and the acquire that found none.
import { beforeEach, describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { acquireWorkspace, validateWorkspace } from "./lifecycle.js";
import { portExhaustion, releaseWorkspacePorts } from "./portRelease.js";
import { readState, setState, writeState } from "./contract.js";
import { useTempGitRepo } from "../test-helpers/tempGitRepo.js";

// Exact ports are asserted, so allocation reads the reservations alone, not what else the host has bound.
const opts = { skipSetup: true, skipHooks: true, skipPool: true, noPortProbe: true };
const repo = useTempGitRepo("ws-ports-");

beforeEach(() => {
  fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
  fs.writeFileSync(path.join(repo.root, ".codecast/workspace.toml"), "[ports.web]\nbase = 41000\nrange = 100\n\n[ports.api]\nbase = 41001\nrange = 100\n");
});

/** A workspace record holding resource index `index`, as an acquire in flight writes it. */
function holdIndex(name: string, index: number) {
  writeState(repo.root, {
    name,
    path: path.join(repo.root, ".codecast/worktrees", name),
    branch: `codecast/${name}`,
    resourceIndex: index,
    state: "creating",
    manifest: {
      setup: { copy: [], install: [], generate: [], migrate: [], share: [] },
      ports: { web: { base: 41000, range: 100 }, api: { base: 41001, range: 100 } },
      services: {},
      env: {},
      teardown: { run: [] },
      browser: { enabled: false, headless: true, cdpPort: { base: 9222, range: 100 } },
      backend: "local",
    },
    ports: { web: 41000 + index * 100, api: 41001 + index * 100 },
    env: {},
    updatedAt: new Date().toISOString(),
  });
}

describe("workspace ports given up and reclaimed", () => {
  // `cast flow run` acquires with --branch and --skip-pool; dead holders must not exhaust that path either.
  test("a branch acquire whose every index is held by dead workspaces reclaims their slots and takes the first", async () => {
    for (let index = 0; index < 40; index++) {
      holdIndex(`ended-${index}`, index);
      setState(repo.root, `ended-${index}`, "ready"); // its worktree directory never existed, or is gone
    }
    execSync("git branch pl/change", { cwd: repo.root });
    const run = await acquireWorkspace(repo.root, "change-ct-1", { ...opts, branch: "pl/change" });
    expect(run.workspace.resourceIndex).toBe(0);
    expect(run.workspace.branch).toBe("pl/change");
    expect(run.notices?.join("\n")).toContain(`reclaimed 40 port slot(s) from workspaces whose worktree or branch is gone (40 in ${fs.realpathSync(repo.root)};`);
  }, 15000);

  // ct-102049: every acquire, in any repo, listed the same 177 dead workspaces by name.
  test("a dead workspace is named once, in one short line, and its record is kept", async () => {
    for (let index = 0; index < 3; index++) {
      holdIndex(`ended-${index}`, index);
      setState(repo.root, `ended-${index}`, "ready");
    }
    const first = await acquireWorkspace(repo.root, "first", opts);
    const notice = first.notices?.find((line) => line.startsWith("reclaimed")) ?? "";
    expect(notice).toBe(`reclaimed 3 port slot(s) from workspaces whose worktree or branch is gone (3 in ${fs.realpathSync(repo.root)}; \`cast ws ls\` there lists them)`);
    expect(readState(repo.root, "ended-1")).toMatchObject({ state: "ready", portsReclaimedAt: expect.any(String) });

    holdIndex("ended-later", 9);
    setState(repo.root, "ended-later", "ready");
    const second = await acquireWorkspace(repo.root, "second", opts);
    expect(second.notices?.filter((line) => line.startsWith("reclaimed"))).toEqual([
      `reclaimed 1 port slot(s) from workspaces whose worktree or branch is gone (1 in ${fs.realpathSync(repo.root)}; \`cast ws ls\` there lists them)`,
    ]);
    const third = await acquireWorkspace(repo.root, "third", opts);
    expect(third.notices?.filter((line) => line.startsWith("reclaimed")) ?? []).toEqual([]);
    // Still reclaimed: the marked records' slots stay free for the next acquire.
    expect(third.workspace.resourceIndex).toBe(2);
  }, 15000);

  test("a no-port acquire of a ready workspace gives its ports up in place and says nothing of others' slots", async () => {
    const first = await acquireWorkspace(repo.root, "worker", opts);
    fs.writeFileSync(path.join(first.workspace.path, "kept.txt"), "work in progress\n");
    holdIndex("gone", 5);
    setState(repo.root, "gone", "ready");
    const worker = await acquireWorkspace(repo.root, "worker", { ...opts, noPorts: true });
    expect(worker.created).toBe(false);
    expect(worker.notices ?? []).toEqual([]);
    expect(readState(repo.root, "worker")).toMatchObject({ noPorts: true, ports: {}, state: "ready" });
    expect(readState(repo.root, "worker")?.env.PORT_WEB).toBeUndefined();
    expect(fs.readFileSync(path.join(first.workspace.path, "kept.txt"), "utf8")).toBe("work in progress\n");
  });

  test("when every slot is taken, the trees ended runs kept give theirs up and the acquire goes on", async () => {
    for (let index = 0; index < 40; index++) holdIndex(`held-${index}`, index);
    for (let index = 0; index < 40; index++) setState(repo.root, `held-${index}`, "ready");
    // Their trees and branches stand, so none is stale: only the sweep frees one.
    for (let index = 0; index < 40; index++) {
      fs.mkdirSync(path.join(repo.root, ".codecast/worktrees", `held-${index}`), { recursive: true });
      execSync(`git branch codecast/held-${index}`, { cwd: repo.root });
    }
    const sweep = portExhaustion.sweep;
    const swept: string[] = [];
    portExhaustion.sweep = async (root) => { swept.push(root); return (await releaseWorkspacePorts(root, "held-7")) ? ["held-7"] : []; };
    try {
      const late = await acquireWorkspace(repo.root, "late", opts);
      expect(swept).toEqual([repo.root]);
      expect(late.workspace.resourceIndex).toBe(7);
      expect(late.notices?.join("\n")).toContain("freed those of 1 tree(s) ended runs kept (held-7)");
      portExhaustion.sweep = async () => [];
      const failure = await acquireWorkspace(repo.root, "later", opts).catch((error: Error) => error.message);
      expect(failure).toContain("no free port for workspace 'later'");
    } finally {
      portExhaustion.sweep = sweep;
    }
  }, 30000);

  test("releaseWorkspacePorts frees a kept workspace's slot and leaves its tree", async () => {
    const kept = await acquireWorkspace(repo.root, "kept", opts);
    expect(await releaseWorkspacePorts(repo.root, "kept")).toBe(true);
    expect(await releaseWorkspacePorts(repo.root, "kept")).toBe(false);
    expect(fs.existsSync(kept.workspace.path)).toBe(true);
    expect(readState(repo.root, "kept")).toMatchObject({ noPorts: true, ports: {}, branch: "codecast/kept" });
    const next = await acquireWorkspace(repo.root, "next", opts);
    expect(next.workspace.ports).toEqual(kept.workspace.ports);
    expect((await validateWorkspace(repo.root, "kept")).ok).toBe(true);
  });
});
