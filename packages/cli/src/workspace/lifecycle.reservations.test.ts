import { describe, test, expect, spyOn } from "bun:test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireRootCheckout,
  acquireWorkspace,
  healWorkspace,
  releaseWorkspace,
} from "./lifecycle.js";
import { readState, setState, writeState } from "./contract.js";
import { SWEEPING_PREFIX } from "./trash.js";
import { useTempGitRepo } from "../test-helpers/tempGitRepo.js";

const repo = useTempGitRepo("ws-lifecycle-");

describe("workspace port reservations", () => {
  // These tests assert exact ports, so allocation reads the reservations alone: a CI host
  // running other shards in parallel can hold 41000 at any moment.
  const opts = { skipSetup: true, skipHooks: true, skipPool: true, noPortProbe: true };
  // For tests that bind a real port or meet the warm pool, whose pre-warm probes the host itself.
  const probingOpts = { skipSetup: true, skipHooks: true, skipPool: true };

  test("operation ownership survives process boundaries and fails closed after a crashed holder", async () => {
    const marker = path.join(repo.root, "lease-held");
    const orphanFinished = path.join(repo.root, "orphan-finished");
    const child = Bun.spawn([process.execPath, "-e", `
      import { withWorkspaceOperation } from ${JSON.stringify(path.join(import.meta.dir, "portReservations.ts"))};
      await withWorkspaceOperation(${JSON.stringify(repo.root)}, "crash", async () => {
        const orphan = Bun.spawn(["sh", "-c", ${JSON.stringify(`sleep 0.5; touch ${JSON.stringify(orphanFinished)}`)}], { stdout: "ignore", stderr: "ignore" });
        await Bun.write(${JSON.stringify(marker)}, "held");
        await orphan.exited;
      });
    `], { stdout: "ignore", stderr: "pipe", env: process.env });
    const { withWorkspaceOperation } = await import("./portReservations.js");
    try {
      for (let i = 0; i < 200 && !fs.existsSync(marker); i++) await Bun.sleep(10);
      expect(fs.existsSync(marker)).toBe(true);
      await expect(withWorkspaceOperation(repo.root, "crash", async () => "collision")).rejects.toThrow("operation in progress");
      expect(await withWorkspaceOperation(repo.root, "independent", async () => "separate")).toBe("separate");
    } finally {
      child.kill("SIGKILL");
      await child.exited;
    }
    await expect(withWorkspaceOperation(repo.root, "crash", async () => "unsafe recovery")).rejects.toThrow("interrupted operation");
    for (let i = 0; i < 200 && !fs.existsSync(orphanFinished); i++) await Bun.sleep(10);
    expect(fs.existsSync(orphanFinished)).toBe(true);
  });

  test("same-name retry cannot run setup while creation is in progress", async () => {
    fs.mkdirSync(path.join(repo.root, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(repo.root, ".codecast/workspace.toml"), '[setup]\ninstall = ["echo run >> setup.log; sleep 0.3"]\n');
    const first = acquireWorkspace(repo.root, "same", { ...opts, skipSetup: false });
    for (let i = 0; i < 100 && readState(repo.root, "same")?.state !== "creating"; i++) {
      await Bun.sleep(5);
    }
    expect(readState(repo.root, "same")?.state).toBe("creating");
    await expect(acquireWorkspace(repo.root, "same", opts)).rejects.toThrow("operation in progress");
    await expect(releaseWorkspace(repo.root, "same")).rejects.toThrow("operation in progress");
    await expect(healWorkspace(repo.root, "same")).rejects.toThrow("operation in progress");
    const result = await first;
    expect(fs.readFileSync(path.join(result.workspace.path, "setup.log"), "utf8")).toBe("run\n");
    setState(repo.root, "same", "destroying");
    expect((await acquireWorkspace(repo.root, "same", opts)).workspace.state).toBe("ready");
  });

  test("destroy trashes the worktree, retires private cache, and leaves git consistent", async () => {
    const { workspace } = await acquireWorkspace(repo.root, "slow-remove", opts);
    const cache = path.join(repo.root, ".codecast/workspaces/slow-remove/bun-cache");
    fs.mkdirSync(cache, { recursive: true });
    fs.writeFileSync(path.join(cache, "package"), "private");
    fs.writeFileSync(path.join(workspace.path, "keepme.txt"), "recoverable");

    let removing!: () => void;
    let resumeRemoval!: () => void;
    const removalStarted = new Promise<void>((resolve) => { removing = resolve; });
    const removalAllowed = new Promise<void>((resolve) => { resumeRemoval = resolve; });
    const remove = fs.promises.rm.bind(fs.promises);
    const heldRemoval = spyOn(fs.promises, "rm").mockImplementation(async (target, options) => {
      if (String(target).startsWith(path.join(repo.root, ".codecast/workspaces/_released-"))) {
        removing();
        await removalAllowed;
      }
      return remove(target, options);
    });
    const releasing = releaseWorkspace(repo.root, workspace.name);
    try {
      await Promise.race([removalStarted, releasing.then(() => { throw new Error("release finished before the removal barrier"); })]);
      await expect(releaseWorkspace(repo.root, workspace.name)).rejects.toThrow("operation in progress");
    } finally {
      resumeRemoval();
      await releasing;
      heldRemoval.mockRestore();
    }

    expect(fs.existsSync(workspace.path)).toBe(false);
    const worktreesDir = path.join(repo.root, ".codecast/worktrees");
    const trash = fs.readdirSync(worktreesDir).filter((n) => n.startsWith("_trash-"));
    expect(trash).toHaveLength(1);
    expect(fs.readFileSync(path.join(worktreesDir, trash[0]!, "keepme.txt"), "utf8")).toBe("recoverable");
    expect(fs.existsSync(cache)).toBe(false);
    expect(readState(repo.root, workspace.name)).toBeNull();
    expect(fs.readdirSync(path.join(repo.root, ".codecast/workspaces")).filter((n) => n.startsWith("_released-"))).toEqual([]);
    expect(execSync("git worktree list", { cwd: repo.root, encoding: "utf8" })).not.toContain("slow-remove");

    const replacement = await acquireWorkspace(repo.root, workspace.name, opts);
    expect(replacement.workspace.state).toBe("ready");
    expect(fs.existsSync(replacement.workspace.path)).toBe(true);
    expect(fs.existsSync(path.join(replacement.workspace.path, "keepme.txt"))).toBe(false);
  });

  test("acquire hands trash past its grace period to a background rm and keeps fresh trash", async () => {
    const { workspace } = await acquireWorkspace(repo.root, "sweepable", opts);
    await releaseWorkspace(repo.root, workspace.name);
    const worktreesDir = path.join(repo.root, ".codecast/worktrees");
    const [fresh] = fs.readdirSync(worktreesDir).filter((n) => n.startsWith("_trash-"));
    expect(fresh).toBeDefined();

    await acquireWorkspace(repo.root, "next-one", opts);
    expect(fs.existsSync(path.join(worktreesDir, fresh!))).toBe(true);

    const longAgo = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(path.join(worktreesDir, fresh!), longAgo, longAgo);
    await acquireWorkspace(repo.root, "later-one", opts);
    // Acquire claims it at once and never waits on the bytes: what is left is a
    // claim a detached low-priority rm deletes in its own time (trash.test covers the delete).
    expect(fs.existsSync(path.join(worktreesDir, fresh!))).toBe(false);
    expect(fs.readdirSync(worktreesDir).filter((n) => n.startsWith("_trash-") && !n.startsWith(SWEEPING_PREFIX))).toEqual([]);
  }, 20000);

  test("a failed trash rename preserves the tree and reservation for retry", async () => {
    manifest();
    const { workspace } = await acquireWorkspace(repo.root, "retained", opts);
    fs.writeFileSync(path.join(workspace.path, "recover.txt"), "keep");
    const rename = fs.renameSync;
    const fault = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === workspace.path) throw new Error("rename denied");
      return rename(from, to);
    });
    try {
      await expect(releaseWorkspace(repo.root, "retained")).rejects.toThrow("rename denied");
      expect(fs.readFileSync(path.join(workspace.path, "recover.txt"), "utf8")).toBe("keep");
      expect(readState(repo.root, "retained")?.state).toBe("destroying");
      const next = await acquireWorkspace(repo.root, "next", opts);
      expect(next.workspace.ports.web).not.toBe(workspace.ports.web);
    } finally {
      fault.mockRestore();
    }
    await releaseWorkspace(repo.root, "retained");
    expect(readState(repo.root, "retained")).toBeNull();
    expect(fs.existsSync(workspace.path)).toBe(false);
  });

  test("CLI reacquires a ready workspace with a listening service and separates warnings", async () => {
    manifest();
    const { workspace } = await acquireWorkspace(repo.root, "serving", probingOpts);
    const server = Bun.serve({ hostname: "127.0.0.1", port: workspace.ports.web, fetch: () => new Response("ready") });
    try {
      const child = Bun.spawn([process.execPath, "-e", `
        import { Command } from "commander";
        import { registerWorkspaceCommand } from ${JSON.stringify(path.join(import.meta.dir, "cli.ts"))};
        process.chdir(${JSON.stringify(repo.root)});
        const program = new Command();
        registerWorkspaceCommand(program);
        await program.parseAsync(["bun", "cast", "workspace", "acquire", "serving", "--json"]);
      `], { stdout: "pipe", stderr: "pipe", env: process.env });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect(stderr).toBe("");
      expect(code).toBe(0);
      const result = JSON.parse(stdout);
      expect(result.created).toBe(false);
      expect(result.contract).toMatchObject({ ok: true, failures: [] });
      expect(result.contract.warnings[0].name).toBe("port-free:web");
      const { parseAcquireOutput } = await import("../cloud/prepare.js");
      expect(parseAcquireOutput("serving", stdout).ports).toEqual(workspace.ports);
    } finally {
      server.stop(true);
    }
  });

  function manifest(root = repo.root, portName = "web") {
    fs.mkdirSync(path.join(root, ".codecast"), { recursive: true });
    fs.writeFileSync(path.join(root, ".codecast/workspace.toml"), `
[ports.${portName}]
base = 41000
range = 100

[ports.api]
base = 41001
range = 100
`);
  }

  // These test port reservation, not the materialize slot (machineSlot.ts): a cap of 3 and a calm memory read keep all three from waiting.
  async function acquireInProcess(root: string, name: string) {
    const child = Bun.spawn([process.execPath, "-e", `
      import { acquireWorkspace } from ${JSON.stringify(path.join(import.meta.dir, "lifecycle.ts"))};
      (await import(${JSON.stringify(path.join(import.meta.dir, "..", "watcherMemory.ts"))})).machineMemoryProbe.read = () => null;
      const result = await acquireWorkspace(${JSON.stringify(root)}, ${JSON.stringify(name)}, ${JSON.stringify(opts)});
      console.log(JSON.stringify(result));
    `], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CAST_MATERIALIZE_MAX: "3" } });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout.length).toBeGreaterThan(0);
    return JSON.parse(stdout) as Awaited<ReturnType<typeof acquireWorkspace>>;
  }

  test("three concurrent acquires reserve distinct ports before any listener, then release and reuse", async () => {
    manifest();
    const results = await Promise.all(["one", "two", "three"].map((name) => acquireWorkspace(repo.root, name, opts)));
    expect(results.flatMap(({ workspace }) => workspace.contract?.checks.filter((check) => !check.ok && !check.name.startsWith("port-free:")) ?? [])).toEqual([]);
    const ports = results.flatMap(({ workspace }) => Object.values(workspace.ports));
    expect(new Set(ports).size).toBe(6);
    expect(results.map(({ workspace }) => workspace.resourceIndex).sort()).toEqual([0, 1, 2]);
    const first = results.find(({ workspace }) => workspace.resourceIndex === 0)!.workspace;
    const attached = await acquireWorkspace(repo.root, first.name, { ...opts, resourceIndex: 8 });
    expect(attached.created).toBe(false);
    expect(attached.workspace.ports).toEqual(first.ports);
    expect(attached.workspace.resourceIndex).toBe(first.resourceIndex);
    const fourth = await acquireWorkspace(repo.root, "four", opts);
    expect(fourth.workspace.resourceIndex).toBe(3);
    await releaseWorkspace(repo.root, first.name);
    const replacement = await acquireWorkspace(repo.root, "replacement", opts);
    expect(replacement.workspace.ports).toEqual(first.ports);
    expect(replacement.workspace.resourceIndex).toBe(0);
  }, 15000);

  test("three separate processes reserve ports durably across repositories and port names", async () => {
    manifest();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ws-ports-other-"));
    repo.extraRepos.push(other);
    execSync(`git clone -q ${JSON.stringify(repo.root)} ${JSON.stringify(other)}`);
    manifest(other, "frontend");
    const results = await Promise.all([
      acquireInProcess(repo.root, "one"),
      acquireInProcess(repo.root, "two"),
      acquireInProcess(other, "three"),
    ]);
    expect(new Set(results.flatMap(({ workspace }) => Object.values(workspace.ports))).size).toBe(6);
    const fourth = await acquireInProcess(other, "four");
    expect(fourth.workspace.resourceIndex).toBe(3);
    const attached = await acquireInProcess(repo.root, "one");
    expect(attached.created).toBe(false);
    expect(attached.workspace.ports).toEqual(results[0]!.workspace.ports);
    await releaseWorkspace(repo.root, "one");
    const reused = await acquireInProcess(other, "reused");
    expect(reused.workspace.resourceIndex).toBe(results[0]!.workspace.resourceIndex);
  }, 15000);

  test("respects pre-existing and broken workspace states and retains their resource index", async () => {
    manifest();
    const original = (await acquireWorkspace(repo.root, "original", { ...opts, resourceIndex: 4 })).workspace;
    fs.rmSync(path.join(process.env.CODECAST_DIR!, "workspace-ports"), { recursive: true, force: true });
    setState(repo.root, "original", "broken");
    const next = await acquireWorkspace(repo.root, "next", { ...opts, resourceIndex: 4 });
    expect(next.workspace.resourceIndex).toBe(5);
    const repaired = await acquireWorkspace(repo.root, "original", opts);
    expect(repaired.workspace.resourceIndex).toBe(4);
    expect(repaired.workspace.ports).toEqual(original.ports);
  });

  test("release removes the final reservation and reacquiring the same name reuses its ports", async () => {
    manifest();
    const first = await acquireWorkspace(repo.root, "one", opts);
    await releaseWorkspace(repo.root, "one");
    const index = path.join(process.env.CODECAST_DIR!, "workspace-ports", "repositories.json");
    expect(JSON.parse(fs.readFileSync(index, "utf8"))).toEqual([]);
    const reused = await acquireWorkspace(repo.root, "one", opts);
    expect(reused.created).toBe(true);
    expect(reused.workspace.ports).toEqual(first.workspace.ports);
  });

  test("pool claim transfers the reservation and release makes the ports reusable", async () => {
    manifest();
    const opts = probingOpts;
    const { maintainPool, waitForReadySlot } = await import("./pool/manager.js");
    await maintainPool(repo.root, 1);
    expect(await waitForReadySlot(repo.root, { timeoutMs: 15000, pollMs: 50 })).not.toBeNull();
    const pooled = readState(repo.root, "pool-0")!;
    const claimed = await acquireWorkspace(repo.root, "claimed", { ...opts, skipPool: false });
    expect(claimed.workspace.ports).toEqual(pooled.ports);
    expect(readState(repo.root, "pool-0")).toBeNull();
    const next = await acquireWorkspace(repo.root, "next", opts);
    expect(next.workspace.resourceIndex).toBeGreaterThan(pooled.resourceIndex);
    await releaseWorkspace(repo.root, "claimed");
    const reused = await acquireWorkspace(repo.root, "reuse", opts);
    expect(reused.workspace.ports).toEqual(pooled.ports);
  }, 20000);

  test("ignores nonlocal workspace states when reserving local ports", async () => {
    manifest();
    await acquireWorkspace(repo.root, "remote-record", opts);
    const state = readState(repo.root, "remote-record")!;
    writeState(repo.root, { ...state, manifest: { ...state.manifest, backend: "e2b" } });
    const local = await acquireWorkspace(repo.root, "local", opts);
    expect(local.workspace.resourceIndex).toBe(0);
  });

  test("prunes reservations when a registered repository disappears", async () => {
    manifest();
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "ws-ports-stale-"));
    repo.extraRepos.push(other);
    execSync(`git clone -q ${JSON.stringify(repo.root)} ${JSON.stringify(other)}`);
    manifest(other);
    const first = await acquireWorkspace(other, "gone", opts);
    fs.rmSync(other, { recursive: true, force: true });
    const reused = await acquireWorkspace(repo.root, "reuse", opts);
    expect(reused.workspace.ports).toEqual(first.workspace.ports);
  });
  function holdIndex(root: string, name: string, index: number) {
    writeState(root, {
      name,
      path: path.join(root, ".codecast/worktrees", name),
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

  test("reclaims the ports of a workspace whose worktree directory is gone", async () => {
    manifest();
    const first = await acquireWorkspace(repo.root, "gone", opts);
    fs.rmSync(first.workspace.path, { recursive: true, force: true });
    const reused = await acquireWorkspace(repo.root, "reuse", opts);
    expect(reused.workspace.ports).toEqual(first.workspace.ports);
    expect(reused.notices?.join("\n")).toContain("reclaimed 1 port slot(s) from workspaces whose worktree or branch is gone");
  });

  test("keeps root checkout ports when its recorded branch was deleted", async () => {
    manifest();
    const first = await acquireRootCheckout(repo.root, opts);
    execSync("git checkout -q -b replacement && git branch -D main", { cwd: repo.root });
    const next = await acquireWorkspace(repo.root, "next", opts);
    expect(next.workspace.ports.web).not.toBe(first.workspace.ports.web);
    expect(next.notices ?? []).toEqual([]);
  });

  test("keeps missing worktree ports while an operation still owns them", async () => {
    manifest();
    const first = await acquireWorkspace(repo.root, "owned", opts);
    const { withWorkspaceOperation } = await import("./portReservations.js");
    await withWorkspaceOperation(repo.root, "owned", async () => {
      fs.rmSync(first.workspace.path, { recursive: true, force: true });
      setState(repo.root, "owned", "broken");
      const next = await acquireWorkspace(repo.root, "next", opts);
      expect(next.workspace.ports.web).not.toBe(first.workspace.ports.web);
      expect(next.notices ?? []).toEqual([]);
    });
  });

  test("no-port acquire skips a ready pool slot and leaves its reservation intact", async () => {
    manifest();
    const { maintainPool, waitForReadySlot } = await import("./pool/manager.js");
    await maintainPool(repo.root, 1);
    expect(await waitForReadySlot(repo.root, { timeoutMs: 15000, pollMs: 50 })).not.toBeNull();
    const pooled = readState(repo.root, "pool-0")!;
    const worker = await acquireWorkspace(repo.root, "worker", { ...opts, noPorts: true, skipPool: false });
    expect(worker.workspace.ports).toEqual({});
    expect(worker.workspace.noPorts).toBe(true);
    expect(readState(repo.root, "pool-0")?.ports).toEqual(pooled.ports);
    const server = await acquireWorkspace(repo.root, "server", opts);
    expect(server.workspace.ports.web).not.toBe(pooled.ports.web);
  }, 20000);

  test("no-port reacquire releases a ready workspace's old reservation", async () => {
    manifest();
    const first = await acquireWorkspace(repo.root, "worker", opts);
    const worker = await acquireWorkspace(repo.root, "worker", { ...opts, noPorts: true });
    expect(worker.workspace.ports).toEqual({});
    expect(worker.workspace.env.PORT_WEB).toBeUndefined();
    const server = await acquireWorkspace(repo.root, "server", opts);
    expect(server.workspace.ports).toEqual(first.workspace.ports);
  });

  test("reclaims the ports of a workspace whose branch was deleted", async () => {
    manifest();
    const first = await acquireWorkspace(repo.root, "unbranched", opts);
    execSync("git update-ref -d refs/heads/codecast/unbranched", { cwd: repo.root });
    const reused = await acquireWorkspace(repo.root, "reuse", opts);
    expect(reused.workspace.ports).toEqual(first.workspace.ports);
    expect(reused.notices?.join("\n")).toContain("reclaimed 1 port slot(s) from workspaces whose worktree or branch is gone");
  });

  test("keeps the reservation of a workspace that is still being created", async () => {
    manifest();
    holdIndex(repo.root, "in-flight", 0);
    const next = await acquireWorkspace(repo.root, "next", opts);
    expect(next.workspace.resourceIndex).toBe(1);
    expect(next.notices ?? []).toEqual([]);
  });

  test("extends the range by the pool's own size when every pooled index is taken", async () => {
    manifest();
    for (let index = 0; index < 10; index++) holdIndex(repo.root, `held-${index}`, index);
    const eleventh = await acquireWorkspace(repo.root, "eleventh", opts);
    expect(eleventh.workspace.resourceIndex).toBe(10);
    expect(eleventh.workspace.ports).toEqual({ web: 42000, api: 42001 });
    expect(eleventh.notices?.join("\n")).toContain(
      "port pool of 10 indices exhausted; extended the range to indices 10-19 and took index 10",
    );
  });

  test("names the workspaces holding the ports when even the extended range is full", async () => {
    manifest();
    for (let index = 0; index < 40; index++) holdIndex(repo.root, `held-${index}`, index);
    const failure = await acquireWorkspace(repo.root, "late", opts).catch((error: Error) => error.message);
    expect(failure).toContain("no free port for workspace 'late': every port for indices 0-39 is taken");
    expect(failure).toContain("held by: held-0 (web=41000 api=41001)");
    expect(failure).toContain("and 30 more");
    expect(failure).toContain("cast ws acquire late --no-ports");
  }, 15000);

  test("--no-ports allocates nothing, records the choice, and leaves the pool alone", async () => {
    manifest();
    const worker = await acquireWorkspace(repo.root, "worker", { ...opts, noPorts: true });
    expect(worker.workspace.ports).toEqual({});
    expect(worker.workspace.contract?.checks.some((check) => check.name.startsWith("port"))).toBe(false);
    expect(readState(repo.root, "worker")).toMatchObject({ noPorts: true, ports: {} });

    const neighbour = await acquireWorkspace(repo.root, "neighbour", opts);
    expect(neighbour.workspace.ports).toEqual({ web: 41000, api: 41001 });

    setState(repo.root, "worker", "broken");
    const reacquired = await acquireWorkspace(repo.root, "worker", opts);
    expect(reacquired.workspace.ports).toEqual({});
    expect(reacquired.workspace.noPorts).toBe(true);
  });
});
