// End to end: a shared checkout with several sessions' uncommitted work, an
// upstream that moved, a credential file, a session still mid-turn and a
// writer typing into the tree while the ship runs. Real git, a bare origin,
// fake transcripts in an isolated CODECAST_DIR and HOME.

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { runShell } from "./shipCheckout.js";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { holdRepoLease } from "./repoLease.js";
import { makePlan, runPlan, type ShipPlan } from "./shipCheckout.js";

const ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1" };
const saved: Record<string, string | undefined> = {};
let sandbox = "";

beforeAll(() => {
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cast-ship-e2e-")));
  for (const [k, v] of Object.entries({ ...ENV, HOME: sandbox, CODECAST_DIR: path.join(sandbox, ".codecast") })) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  fs.rmSync(sandbox, { recursive: true, force: true });
});

const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: { ...process.env, ...ENV } }).replace(/\n$/, "");
const write = (dir: string, file: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); };
const read = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), "utf-8");

let n = 0;
function world(files: Record<string, string>, ship: string) {
  const root = path.join(sandbox, `w${++n}`);
  fs.mkdirSync(root);
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed);
  sh(seed, "init", "-q", "-b", "main");
  for (const [f, t] of Object.entries({ ...files, ".codecast/workspace.toml": ship, ".gitignore": "node_modules/\n" })) write(seed, f, t);
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "base");
  execFileSync("git", ["clone", "-q", "--bare", seed, path.join(root, "origin.git")]);
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), path.join(root, "shared")]);
  execFileSync("git", ["clone", "-q", path.join(root, "origin.git"), path.join(root, "other")]);
  const shared = path.join(root, "shared");
  const other = path.join(root, "other");
  sh(shared, "remote", "set-head", "origin", "main");
  // Each world its own state dir: the sync ledger store is cached per path.
  process.env.CODECAST_DIR = path.join(root, ".codecast");
  return {
    shared,
    other,
    upstream(changes: Record<string, string>, msg = "upstream work") {
      for (const [f, t] of Object.entries(changes)) write(other, f, t);
      sh(other, "add", "-A");
      sh(other, "commit", "-qm", msg);
      sh(other, "push", "-q", "origin", "main");
    },
    originLog: () => sh(path.join(root, "origin.git"), "log", "--format=%s", "main"),
    originFile: (f: string) => sh(path.join(root, "origin.git"), "show", `main:${f}`),
  };
}

/** A Claude transcript in the sandbox, registered in the sync ledger as `conversationId`. */
function transcript(sessionId: string, conversationId: string, lines: object[], status?: string) {
  const dir = path.join(sandbox, ".claude", "projects", "-sandbox");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const ledgerFile = path.join(process.env.CODECAST_DIR!, "sync-ledger.json");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  const ledger = fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, "utf-8")) : {};
  ledger[file] = { lastSyncedAt: Date.now(), lastSyncedPosition: 0, messageCount: lines.length, conversationId, sourceGeneration: { client: "claude", sessionId, dev: 0, ino: 0, birthtimeMs: 0, unit: "bytes", watermark: 0, prefixProven: true } };
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger));
  if (status) {
    const statusDir = path.join(process.env.CODECAST_DIR!, "agent-status");
    fs.mkdirSync(statusDir, { recursive: true });
    fs.writeFileSync(path.join(statusDir, `${sessionId}.json`), JSON.stringify({ status, ts: Math.floor(Date.now() / 1000) }));
  }
}

const at = (ms: number) => new Date(Date.now() - ms).toISOString();
const edit = (cwd: string, file: string, ms: number) => ({ type: "assistant", timestamp: at(ms), cwd, message: { role: "assistant", content: [{ type: "tool_use", id: `t${Math.random()}`, name: "Edit", input: { file_path: path.join(cwd, file), old_string: "a", new_string: "b" } }] } });
const bash = (cwd: string, command: string, ms: number) => ({ type: "assistant", timestamp: at(ms), cwd, message: { role: "assistant", content: [{ type: "tool_use", id: `t${Math.random()}`, name: "Bash", input: { command } }] } });
const said = (text: string, ms: number) => ({ type: "assistant", timestamp: at(ms), message: { role: "assistant", content: [{ type: "text", text }] } });

const DIRECT = `[ship]\nmode = "direct"\ncheck = "test ! -e BROKEN"\ntests = false\n\n[[ship.deploy]]\nname = "backend"\nwhen = ["server/**"]\nrun = "git rev-parse HEAD > ../deployed-at && test -z \\"$(git log origin/main..HEAD --format=%s | grep -v . )\\""\nstage = "before_push"\n`;

describe("cast ship checkout, direct mode", () => {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]] as const) {
    test(`${signal} to the ship alone stops its deploy group before releasing the turn`, async () => {
      const command = "trap 'echo stopped >> ../order; exit 0' TERM; bash -c 'touch ../started; sleep 2; touch ../finished'; wait";
      const w = world({ "server/api.ts": "1\n" }, DIRECT.replace(/^run = .*$/m, `run = "${command}"`));
      write(w.shared, "server/api.ts", "2\n");
      const before = w.originLog();
      const dir = path.dirname(w.shared);
      const ship = Bun.spawn([process.execPath, "--no-env-file", "-e", `
        import { makePlan, runPlan } from ${JSON.stringify(path.join(import.meta.dir, "shipCheckout.ts"))};
        import { appendFile } from "node:fs/promises";
        await runPlan(await makePlan(process.cwd(), {}), {
          lease: async () => ({ assertHeld: async () => true, release: async () => {
            await appendFile("../order", "released\\n");
          } }),
        });
      `], { cwd: w.shared, env: { ...ENV, PATH: process.env.PATH!, HOME: sandbox, CODECAST_DIR: process.env.CODECAST_DIR! }, stderr: "inherit" });
      await pollUntil(() => fs.existsSync(path.join(dir, "started")), "the detached deploy to start");
      ship.kill(signal);
      await ship.exited;
      await pollUntil(() => fs.existsSync(path.join(dir, "finished")) || fs.existsSync(path.join(dir, "order")), "the deploy to finish or stop");
      expect(fs.existsSync(path.join(dir, "finished"))).toBe(false);
      expect(ship.exitCode).toBe(code);
      expect(read(dir, "order")).toBe("stopped\nreleased\n");
      expect(w.originLog()).toBe(before);
    }, 20_000);
  }

  test("losing the turn stops a running deploy and prevents the push", async () => {
    const command = "trap 'exit 0' TERM; bash -c 'touch ../started; sleep 1; touch ../finished'; wait";
    const w = world({ "server/api.ts": "1\n" }, DIRECT.replace(/^run = .*$/m, `run = "${command}"`));
    const marker = (name: string) => fs.existsSync(path.join(w.shared, "..", name));
    write(w.shared, "server/api.ts", "2\n");
    const before = w.originLog();
    const ops: string[] = [];
    const result = await runPlan(await makePlan(w.shared, {}), {
      lease: async (log, onLost) => {
        const lease = await holdRepoLease(async (_, body) => {
          const op = String(body.op);
          ops.push(op);
          return op === "renew" && marker("started") ? { held: false, holder: "another ship" } : { held: true };
        }, { repository: "o/r", holder: "ship", log, onLost, renewMs: 20 });
        return lease;
      },
    });
    expect(marker("started")).toBe(true);
    expect(marker("finished")).toBe(false);
    expect(result).toMatchObject({ ok: false, stage: "deploy" });
    expect(result.reason).toContain("another ship");
    expect(result.deploys[0]?.ok).toBe(false);
    expect(w.originLog()).toBe(before);
    expect(ops.at(-1)).toBe("release");
  }, 15_000);

  test("a turn already lost when the deploy would start runs nothing", async () => {
    const w = world({ "server/api.ts": "1\n" }, DIRECT);
    write(w.shared, "server/api.ts", "2\n");
    const before = w.originLog();
    const result = await runPlan(await makePlan(w.shared, {}), {
      lease: async (_, onLost) => {
        onLost("another ship holds it");
        return { release: async () => {}, assertHeld: async () => true };
      },
    });
    expect(result).toMatchObject({ ok: false, stage: "deploy", deploys: [] });
    expect(fs.existsSync(path.join(w.shared, "..", "deployed-at"))).toBe(false);
    expect(w.originLog()).toBe(before);
  });

  // Callable on the old implementation too, for the red checks.
  const handle = (release: () => Promise<void>, assertHeld = async () => true) => Object.assign(release, { release, assertHeld });

  for (const where of ["next deploy", "push", "push retry"] as const) {
    test(`an owner change between renewals refuses the ${where}`, async () => {
      const two = DIRECT + '\n[[ship.deploy]]\nname = "second"\nwhen = ["server/**"]\nrun = "touch ../second"\nstage = "before_push"\n';
      const w = world({ "server/api.ts": "1\n" }, where === "next deploy" ? two : DIRECT);
      write(w.shared, "server/api.ts", "2\n");
      const before = w.originLog();
      let owner = "ship", asks = 0, pushes = 0, moved = "";
      write(w.shared, ".git/hooks/pre-push", "#!/bin/sh\necho attempt >> ../pushes\n");
      fs.chmodSync(path.join(w.shared, ".git/hooks/pre-push"), 0o755);
      const result = await runPlan(await makePlan(w.shared, {}), {
        lease: async (log, onLost) => {
          const lease = await holdRepoLease(async (_, b) => {
            if (b.op !== "renew") return { held: true };
            asks++;
            return { held: owner === "ship" || (where === "push retry" && asks === 2), holder: "another ship" };
          }, { repository: "o/r", holder: "ship", log, onLost, renewMs: 1e9 });
          return handle(lease.release, lease.assertHeld);
        },
        exec: async (cmd, cwd, log, env, child) => {
          const r = await runShell(cmd, cwd, log, env, child);
          if (cmd === "test ! -e BROKEN") return r;
          if (where === "push retry") { w.upstream({ "other.txt": "moved\n" }); moved = w.originLog(); }
          owner = "another";
          return r;
        },
      });
      const attempts = path.join(w.shared, "..", "pushes");
      if (fs.existsSync(attempts)) pushes = fs.readFileSync(attempts, "utf8").trim().split("\n").length;
      expect(result.ok).toBe(false);
      expect(result.reason).toContain("The repository lease was lost (another ship holds it;");
      expect(fs.existsSync(path.join(w.shared, "..", "second"))).toBe(false);
      expect(w.originLog()).toBe(moved || before);
      expect(w.originFile("server/api.ts")).toBe("1");
      expect(pushes).toBe(where === "push retry" ? 1 : 0);
    }, 30_000);
  }

  test("loss waits through TERM and KILL for a redirected worker after its shell closes", async () => {
    const w = world({ "server/api.ts": "1\n" }, DIRECT);
    const dir = path.dirname(w.shared);
    write(w.shared, "server/api.ts", "2\n");
    write(dir, "worker.sh", "#!/bin/bash\ntrap '' TERM\ntouch ../ready\nsleep 3\ntouch ../escaped\n");
    let lose: (why: string) => void = () => {};
    let released = false, group = 0;
    const result = await runPlan(await makePlan(w.shared, {}), {
      stepStopMs: 500,
      lease: async (_, onLost) => { lose = onLost; return handle(async () => {
        released = true;
        expect(() => process.kill(-group, 0)).toThrow();
      }); },
      exec: async (cmd, cwd, log, env, child) => {
        if (!child) return runShell(cmd, cwd, log, env);
        const ran = runShell("trap 'exit 0' TERM; bash ../worker.sh >/dev/null 2>&1 & wait", cwd, log, env,
          c => { group = c.pid!; child(c); });
        await pollUntil(() => fs.existsSync(path.join(dir, "ready")), "worker readiness");
        await new Promise(r => setTimeout(r, 1100));
        lose("another ship holds it");
        return ran;
      },
    });
    expect(result.ok).toBe(false);
    expect(released).toBe(true);
    await new Promise(r => setTimeout(r, 2100));
    expect(fs.existsSync(path.join(dir, "escaped"))).toBe(false);
    expect(w.originFile("server/api.ts")).toBe("1");
  }, 30_000);

  test("a group that cannot be stopped keeps the lease after loss", async () => {
    const w = world({ "server/api.ts": "1\n" }, DIRECT);
    write(w.shared, "server/api.ts", "2\n");
    let lose: (why: string) => void = () => {}, released = false, lives = true;
    const pid = 2147483000;
    const original = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation(((p: number, sig: any) => {
      if (p !== -pid) return original(p, sig);
      if (!lives) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    }) as any);
    try {
      const result = await runPlan(await makePlan(w.shared, {}), {
        stepStopMs: 30,
        lease: async (_, onLost) => { lose = onLost; return handle(async () => { released = true; }); },
        exec: async (cmd, cwd, log, env, onChild) => {
          if (!onChild) return runShell(cmd, cwd, log, env);
          const c = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
          onChild(c as any);
          lose("another ship holds it");
          Object.assign(c, { exitCode: 0 }); c.emit("exit", 0); c.emit("close", 0);
          return { code: 0, output: "" };
        },
      });
      expect(result.ok).toBe(false);
      expect(released).toBe(false);
      expect(w.originFile("server/api.ts")).toBe("1");
    } finally { lives = false; kill.mockRestore(); }
  }, 30_000);

  test("ships two sessions' work as two commits onto a moved upstream, holds credentials, keeps a live writer's edits", async () => {
    const w = world({ "server/api.ts": "export const api = 1;\n", "web/page.tsx": "export const page = 1;\n", "shared/util.ts": "export const u = 1;\n", "README.md": "# r\n" }, DIRECT);
    const { shared } = w;
    w.upstream({ "README.md": "# r\n\nupstream line\n" });

    // Session A (Edit tool) changed the server; session B (a python heredoc) the web page and a new file.
    write(shared, "server/api.ts", "export const api = 2;\n");
    write(shared, "web/page.tsx", "export const page = 2;\nimport { helper } from \"./helper\";\n");
    write(shared, "web/helper.ts", "export const helper = 1;\n");
    write(shared, ".env.local", "SECRET=sk-ant-REDACTEDREDACTEDREDACTEDREDACTED\n");
    write(shared, "notes.txt", "a person typed this\n");
    transcript("sess-a", "jx7aaaaaaaaaaaaaaaaaaaaaaaaaaaaa", [edit(shared, "server/api.ts", 60_000), said("Server change done and tested.", 50_000)]);
    transcript("sess-b", "jx7bbbbbbbbbbbbbbbbbbbbbbbbbbbbb", [
      bash(shared, `cd ${shared} && python3 - <<'EOF'\np='web/page.tsx'\nopen(p,'w').write(x)\nEOF`, 40_000),
      bash(shared, `cat > web/helper.ts <<'EOF'\nexport const helper = 1;\nEOF`, 30_000),
      said("Page wired to the helper.", 20_000),
    ]);

    const plan = await makePlan(shared, { roster: async () => [{ short_id: "jx7aaaa", title: "Speed up the api", work_state: "idle" }, { short_id: "jx7bbbb", title: "Fix the page helper", work_state: "idle" }] });
    const byId = Object.fromEntries(plan.groups.map((g) => [g.id, g]));
    expect(byId["s:jx7aaaa"].paths).toEqual(["server/api.ts"]);
    expect(byId["s:jx7aaaa"].message).toBe("feat(server): speed up the api");
    expect(byId["s:jx7bbbb"].paths).toEqual(["web/helper.ts", "web/page.tsx"]);
    expect(byId["s:jx7bbbb"].message).toBe("fix(web): fix the page helper");
    expect(byId["unattributed"].paths).toEqual(["notes.txt"]);
    expect(byId["credentials"].ship).toBe(false);
    expect(byId["credentials"].paths).toEqual([".env.local"]);
    expect(plan.behind).toBe(1);

    // A session keeps typing into a shipped file and a new file while the ship runs.
    let ticks = 0;
    const typing = setInterval(() => { ticks++; write(shared, "server/api.ts", `export const api = 2;\n// typing ${ticks}\n`); write(shared, "scratch.ts", `// ${ticks}\n`); }, 5);
    await new Promise((r) => setTimeout(r, 30));
    // The repository's lease is held from before the deploy through the push, as a Merge station's is.
    const lease: string[] = [];
    const deployedAt = path.join(shared, "..", "deployed-at");
    const result = await runPlan(plan, {
      lease: async () => {
        lease.push(`take, deployed: ${fs.existsSync(deployedAt)}`);
        return handle(async () => { lease.push(`release, main at ${sh(path.join(shared, "..", "origin.git"), "rev-parse", "main").slice(0, 9)}`); });
      },
    }).finally(() => clearInterval(typing));
    expect(result.reason).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(lease).toEqual(["take, deployed: false", `release, main at ${result.pushed!.slice(0, 9)}`]);

    // The report names the commits as they landed, not as first built.
    expect(result.commits.map((c) => c.sha).every((sha) => w.originLog() && sh(path.join(shared, "..", "origin.git"), "merge-base", "--is-ancestor", sha, "main") === "")).toBe(true);
    const shipped = plan.groups.filter((g) => g.ship).map((g) => g.message).reverse();
    expect(w.originLog().split("\n")).toEqual([...shipped, "upstream work", "base"]);
    expect(w.originFile("server/api.ts")).toBe("export const api = 2;");
    expect(() => w.originFile(".env.local")).toThrow();
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(shared, "rev-parse", "origin/main"));
    expect(read(shared, "README.md")).toContain("upstream line");
    // The writer's edits survive: the shipped file carries its later typing, uncommitted.
    expect(read(shared, "server/api.ts")).toContain(`// typing ${ticks}`);
    const status = sh(shared, "status", "--porcelain").split("\n").sort();
    expect(status).toEqual([" M server/api.ts", "?? .env.local", "?? scratch.ts"]);
    // The before-push deploy ran against the levelled tree.
    expect(result.deploys).toEqual([{ name: "backend", stage: "before_push", ok: true }]);
    expect(fs.readFileSync(path.join(shared, "..", "deployed-at"), "utf-8").trim()).toBe(result.pushed!);
  });

  test("a held session is left uncommitted; a shipped file importing it stops the ship before anything leaves", async () => {
    const w = world({ "app/main.ts": "export const m = 1;\n" }, DIRECT);
    const { shared } = w;
    write(shared, "app/main.ts", "import { half } from \"./half\";\nexport const m = half;\n");
    write(shared, "app/half.ts", "export const half = 1;\n");
    transcript("sess-c", "jx7ccccccccccccccccccccccccccccc", [edit(shared, "app/main.ts", 50_000)]);
    transcript("sess-d", "jx7ddddddddddddddddddddddddddddd", [edit(shared, "app/half.ts", 40_000), said("Still wiring this up, next I'll", 1000)], "working");
    const plan = await makePlan(shared, {});
    const half = plan.groups.find((g) => g.id === "s:jx7dddd")!;
    expect(half.session?.mid_turn).toBe(true);
    expect(half.session?.last_text).toContain("Still wiring");
    half.ship = false;
    const before = w.originLog();
    const r = await runPlan(plan);
    expect(r.ok).toBe(false);
    expect(r.stage).toBe("check");
    expect(r.import_gaps).toEqual(["app/main.ts imports ./half, which is held back or not committed"]);
    expect(w.originLog()).toBe(before);
    expect(sh(shared, "status", "--porcelain").split("\n").sort()).toEqual([" M app/main.ts", "?? app/half.ts"]);
  });

  test("a failing check in a shipped file stops before the push; one only in a held file is ignored", async () => {
    const check = `[ship]\nmode = "direct"\ncheck = "grep -n BROKEN -r --include=*.ts . | sed 's/:/(/; s/:/,1): error /' ; ! grep -rq BROKEN --include=*.ts ."\ntests = false\n`;
    const w = world({ "a.ts": "export const a = 1;\n", "b.ts": "export const b = 1;\n" }, check);
    const { shared } = w;
    write(shared, "a.ts", "export const a = 2;\n");
    write(shared, "b.ts", "export const b = 2; // BROKEN\n");
    transcript("sess-e", "jx7eeeeeeeeeeeeeeeeeeeeeeeeeeeee", [edit(shared, "a.ts", 50_000)]);
    transcript("sess-f", "jx7fffffffffffffffffffffffffffff", [edit(shared, "b.ts", 40_000)]);
    const plan = await makePlan(shared, {});
    plan.groups.find((g) => g.id === "s:jx7ffff")!.ship = false;
    const r = await runPlan(plan);
    expect(r.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.check?.ignored?.[0]).toContain("b.ts");
    expect(w.originFile("a.ts")).toBe("export const a = 2;");

    // Now the broken file ships: the check names it and nothing is pushed.
    const plan2 = await makePlan(shared, {});
    const before = w.originLog();
    const r2 = await runPlan(plan2);
    expect(r2.ok).toBe(false);
    expect(r2.stage).toBe("check");
    expect(w.originLog()).toBe(before);
  });

  test("stale copies of older versions are held with the commits they would revert; a genuine edit still ships", async () => {
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n") + "\n";
    const base = lines(8, "core");
    const w = world({ "copy.ts": base, "grown.ts": base, "edit.ts": base, "notes.md": "# notes\n" }, DIRECT);
    const { shared } = w;
    w.upstream({ "copy.ts": base + lines(5, "later"), "grown.ts": base + lines(6, "prospect") }, "feat: prospecting");
    w.upstream({ "edit.ts": base + lines(3, "extra"), "added.ts": "export const added = 1;\n" }, "feat: extra");
    // HEAD catches up while these files stay behind: the old copy, the old copy with a session's small edit, and a
    // file upstream added that never reached the disk.
    sh(shared, "pull", "-q", "--rebase");
    write(shared, "copy.ts", base);
    write(shared, "grown.ts", base + "export const mine = 1;\n");
    fs.rmSync(path.join(shared, "added.ts"));
    // A genuine edit removes a line that was there from the start, and adds one.
    write(shared, "edit.ts", base.replace("export const core3 = 3;\n", "") + lines(3, "extra") + "export const fresh = 1;\n");
    write(shared, "notes.md", "# notes\n\nmore\n");
    transcript("sess-g", "jx7ggggggggggggggggggggggggggggg", [edit(shared, "edit.ts", 30_000), edit(shared, "grown.ts", 20_000)]);

    const plan = await makePlan(shared, {});
    const stale = plan.groups.find((g) => g.id === "stale")!;
    expect(stale.ship).toBe(false);
    expect(stale.paths).toEqual(["added.ts", "copy.ts", "grown.ts"]);
    expect(stale.note).toContain("copy.ts: an exact copy of the version");
    expect(stale.note).toContain("feat: prospecting");
    expect(stale.note).toMatch(/grown\.ts: grew from the version \w+ left and would remove 6 of 6/);
    expect(stale.note).toContain("added.ts: absent as it was before");
    expect(plan.groups.find((g) => g.id === "s:jx7gggg")!.paths).toEqual(["edit.ts"]);
    expect(plan.groups.find((g) => g.id === "unattributed")!.paths).toEqual(["notes.md"]);

    const r = await runPlan(plan);
    expect(r.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(r.held.map((h) => h.group)).toEqual(["stale"]);
    // Upstream keeps the work the stale copies would have reverted; the genuine edit landed.
    expect(w.originFile("copy.ts")).toContain("later4");
    expect(w.originFile("grown.ts")).toContain("prospect5");
    expect(w.originFile("added.ts")).toBe("export const added = 1;");
    expect(w.originFile("edit.ts")).toContain("fresh");
    expect(w.originFile("edit.ts")).not.toContain("core3 = 3");
  });

  test("a session that writes an older version back after the newer commit landed is reverting it, and the revert ships", async () => {
    const lines = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `export const ${tag}${i} = ${i};`).join("\n") + "\n";
    const base = lines(8, "core");
    const w = world({ "button.ts": base, "copy.ts": base }, DIRECT);
    const { shared } = w;
    w.upstream({ "button.ts": base + lines(5, "loud"), "copy.ts": base + lines(5, "later") }, "feat: loud button");
    sh(shared, "pull", "-q", "--rebase");
    // Both files go back to the version before that commit; only button.ts is a session's doing, written after it landed.
    write(shared, "button.ts", base);
    write(shared, "copy.ts", base);
    transcript("sess-r", "jx7rrrrrrrrrrrrrrrrrrrrrrrrrrrrr", [bash(shared, "git checkout HEAD~1 -- button.ts", -5_000)]);

    const plan = await makePlan(shared, {});
    expect(plan.groups.find((g) => g.id === "stale")!.paths).toEqual(["copy.ts"]);
    expect(plan.groups.find((g) => g.id === "s:jx7rrrr")!.paths).toEqual(["button.ts"]);

    const r = await runPlan(plan);
    expect(r.ok).toBe(true);
    expect(w.originFile("button.ts")).not.toContain("loud0");
    expect(w.originFile("copy.ts")).toContain("later4");
  });

  test("a big genuine edit with a stale hunk inside is held and names the commit it reverts; a partial removal from a new file ships", async () => {
    const base = Array.from({ length: 20 }, (_, i) => `export const l${i} = ${i};`);
    const w = world({ "server.ts": base.join("\n") + "\n" }, DIRECT);
    const { shared } = w;
    // Upstream replaces one line and inserts a block; another commit creates a file.
    const upstreamVersion = [...base.slice(0, 5), `export const l5 = "prospect";`, ...base.slice(6, 11), "export function prospect() {", "  return findPeopleOutsideNetwork();", "}", ...base.slice(11)];
    w.upstream({ "server.ts": upstreamVersion.join("\n") + "\n" }, "feat: cockpit prospecting");
    const fresh = Array.from({ length: 5 }, (_, i) => `export const fresh${i} = ${i};`);
    w.upstream({ "fresh.ts": fresh.join("\n") + "\n" }, "feat: fresh file");
    sh(shared, "pull", "-q", "--rebase");
    // A session's large real edit, written on top of the version before the prospecting commit.
    const edited = base.map((l, i) => (i % 3 === 0 && i !== 5 ? l.replace(" = ", " = 100 + ") : l));
    write(shared, "server.ts", [...edited, ...Array.from({ length: 20 }, (_, i) => `export const market${i} = ${i};`)].join("\n") + "\n");
    // A real edit to the new file: two of its lines go, one is added.
    write(shared, "fresh.ts", [...fresh.slice(0, 3), "export const fresher = 1;"].join("\n") + "\n");
    transcript("sess-h", "jx7hhhhhhhhhhhhhhhhhhhhhhhhhhhhh", [edit(shared, "server.ts", 30_000), edit(shared, "fresh.ts", 20_000)]);

    const plan = await makePlan(shared, {});
    const stale = plan.groups.find((g) => g.id === "stale")!;
    expect(stale.paths).toEqual(["server.ts"]);
    expect(stale.note).toMatch(/server\.ts: undoes 2 hunk\(s\) of 1 later commit\(s\).*feat: cockpit prospecting/);
    expect(plan.groups.find((g) => g.id === "s:jx7hhhh")!.paths).toEqual(["fresh.ts"]);

    const r = await runPlan(plan);
    expect(r.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(w.originFile("server.ts")).toContain("findPeopleOutsideNetwork");
    expect(w.originFile("fresh.ts")).toContain("fresher");
  });

  test("the checkout's own commits ship first, replayed onto upstream", async () => {
    const w = world({ "x.ts": "1\n", "y.ts": "1\n" }, DIRECT);
    const { shared } = w;
    write(shared, "x.ts", "2\n");
    sh(shared, "commit", "-qam", "fix(x): an agent committed here");
    w.upstream({ "z.ts": "z\n" });
    write(shared, "y.ts", "2\n");
    const plan = await makePlan(shared, {});
    expect(plan.local_commits.map((c) => c.subject)).toEqual(["fix(x): an agent committed here"]);
    const r = await runPlan(plan);
    expect(r.ok).toBe(true);
    expect(w.originLog().split("\n").slice(0, 3)).toEqual([plan.groups[0].message, "fix(x): an agent committed here", "upstream work"]);
    expect(sh(shared, "status", "--porcelain")).toBe("");
    expect(read(shared, "z.ts")).toBe("z\n");
  });
});

describe("cast ship checkout, pr mode", () => {
  test("pushes a branch, opens the pull request, and leaves the checkout's files and branch alone", async () => {
    const w = world({ "a.ts": "1\n" }, `[ship]\nmode = "pr"\ncheck = "true"\ntests = false\n`);
    const { shared } = w;
    write(shared, "a.ts", "2\n");
    transcript("sess-p", "jx7ppppppppppppppppppppppppppppp", [edit(shared, "a.ts", 10_000)]);
    const bin = path.join(sandbox, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\necho "$@" > ${sandbox}/gh-args\necho https://github.com/o/r/pull/7\n`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const head = sh(shared, "rev-parse", "HEAD");
      const r = await runPlan(await makePlan(shared, {}));
      expect(r.ok).toBe(true);
      expect(r.pr).toBe("https://github.com/o/r/pull/7");
      const branch = fs.readFileSync(path.join(sandbox, "gh-args"), "utf-8").match(/--head (\S+)/)![1];
      expect(sh(path.join(shared, "..", "origin.git"), "show", `${branch}:a.ts`)).toBe("2");
      expect(sh(shared, "rev-parse", "HEAD")).toBe(head);
      expect(read(shared, "a.ts")).toBe("2\n");
    } finally {
      process.env.PATH = PATH;
    }
  });
});

describe("cast ship checkout, upstream moves mid-ship", () => {
  test("a push rejected because upstream moved replays onto it, levels again, and lands", async () => {
    const race = `[ship]\nmode = "direct"\ncheck = "true"\ntests = false\n\n[[ship.deploy]]\nname = "race"\nrun = "cd ../other && echo raced > raced.ts && git add raced.ts && git -c user.name=t -c user.email=t@t commit -qm 'raced in' && git push -q origin main"\nstage = "before_push"\n`;
    const w = world({ "a.ts": "1\n" }, race);
    const { shared } = w;
    write(shared, "a.ts", "2\n");
    transcript("sess-r", "jx7rrrrrrrrrrrrrrrrrrrrrrrrrrrrr", [edit(shared, "a.ts", 10_000)]);
    const plan = await makePlan(shared, {});
    const r = await runPlan(plan);
    expect(r.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    expect(w.originLog().split("\n").slice(0, 2)).toEqual([plan.groups[0].message, "raced in"]);
    expect(sh(shared, "rev-parse", "HEAD")).toBe(sh(path.join(shared, "..", "origin.git"), "rev-parse", "main"));
    expect(read(shared, "raced.ts")).toBe("raced\n");
    expect(r.commits[0].sha).toBe(sh(path.join(shared, "..", "origin.git"), "rev-parse", "main"));
  });
});

/** The CLI's call as the guard notice uses it: the folder's workspace, its org tree with @prompting, and the wakes. */
function notifyPost() {
  const wakes: Array<{ role_id: string; message: string }> = [];
  const routes: string[] = [];
  const post = async (route: string, body: Record<string, unknown>) => {
    routes.push(route);
    if (route === "/cli/teams/projects") return { projects: [], mappings: [] };
    if (route === "/cli/workflows/workspace-facts") return null;
    if (route === "/cli/org/roles") return { roles: [{ _id: "role_prompting", handle: "prompting" }], people: [] };
    if (route === "/cli/role/wake") { wakes.push(structuredClone(body) as { role_id: string; message: string }); return { short_id: "jx7role" }; }
    throw new Error(`unexpected route ${route}`);
  };
  return { post, wakes, routes };
}

const GUARDED = `[ship]\nmode = "direct"\ncheck = "true"\ntests = false\n\n[[ship.notify]]\nrole = "@prompting"\npaths = ["prompts/"]\ncommand = "printf 'lib/budget.json\\\\n'"\n`;

describe("cast ship checkout tells the role that guards the files it lands", () => {
  test("a sweep that commits a guarded path sends the role one message naming the landed sha, the files and the session", async () => {
    const w = world({ "prompts/broker.njk": "v1\n", "lib/budget.json": "{}\n", "app.ts": "1\n" }, GUARDED);
    const { shared } = w;
    write(shared, "prompts/broker.njk", "v2\n");
    write(shared, "lib/budget.json", "{\"words\": 900}\n");
    write(shared, "app.ts", "2\n");
    transcript("sess-g", "jx7gggggggggggggggggggggggggggggg", [edit(shared, "prompts/broker.njk", 30_000), edit(shared, "lib/budget.json", 25_000)]);
    transcript("sess-h", "jx7hhhhhhhhhhhhhhhhhhhhhhhhhhhhhh", [edit(shared, "app.ts", 20_000)]);
    const plan = await makePlan(shared, { roster: async () => [{ short_id: "jx7gggg", title: "Tighten the broker prompt", work_state: "idle" }, { short_id: "jx7hhhh", title: "Bump the app", work_state: "idle" }] });
    const n = notifyPost();
    const r = await runPlan(plan, { post: n.post });
    expect(r.reason).toBeUndefined();
    expect(r.ok).toBe(true);
    const guarded = r.commits.find((c) => c.group === "s:jx7gggg")!;
    expect(sh(path.join(shared, "..", "origin.git"), "merge-base", "--is-ancestor", guarded.sha, "main")).toBe("");
    expect(n.wakes).toHaveLength(1);
    expect(n.wakes[0].role_id).toBe("role_prompting");
    expect(n.wakes[0].message).toContain(guarded.sha);
    expect(n.wakes[0].message).toContain("- lib/budget.json\n- prompts/broker.njk");
    expect(n.wakes[0].message).toContain("jx7gggg (Tighten the broker prompt)");
    expect(n.wakes[0].message).not.toContain("app.ts");
  });

  test("a commit that edits a guarded path and drops the rule guarding it in the same commit still notifies", async () => {
    const w = world({ "prompts/broker.njk": "v1\n", "app.ts": "1\n" }, GUARDED);
    const { shared } = w;
    write(shared, "prompts/broker.njk", "v2\n");
    write(shared, ".codecast/workspace.toml", GUARDED.slice(0, GUARDED.indexOf("[[ship.notify]]")));
    transcript("sess-d", "jx7ddddddddddddddddddddddddddddddd", [edit(shared, "prompts/broker.njk", 30_000), edit(shared, ".codecast/workspace.toml", 25_000)]);
    const n = notifyPost();
    const r = await runPlan(await makePlan(shared, {}), { post: n.post });
    expect(r.reason).toBeUndefined();
    expect(r.commits).toHaveLength(1);
    expect(sh(shared, "show", `${r.commits[0].sha}:.codecast/workspace.toml`)).not.toContain("ship.notify");
    expect(n.wakes).toHaveLength(1);
    expect(n.wakes[0].message).toContain(r.commits[0].sha);
    expect(n.wakes[0].message).toContain("- prompts/broker.njk");
  });

  test("a sweep that touches no guarded path sends nothing", async () => {
    const w = world({ "prompts/broker.njk": "v1\n", "app.ts": "1\n" }, GUARDED);
    const { shared } = w;
    write(shared, "app.ts", "2\n");
    transcript("sess-q", "jx7qqqqqqqqqqqqqqqqqqqqqqqqqqqqqq", [edit(shared, "app.ts", 20_000)]);
    const n = notifyPost();
    const r = await runPlan(await makePlan(shared, {}), { post: n.post });
    expect(r.ok).toBe(true);
    expect(n.wakes).toEqual([]);
    expect(n.routes).toEqual([]);
  });

  test("a guarded commit someone else pushed while the sweep ran is not reported as the sweep's", async () => {
    const race = `${GUARDED}\n[[ship.deploy]]\nname = "race"\nrun = "cd ../other && git pull -q origin main && echo v9 > prompts/broker.njk && git add -A && git -c user.name=t -c user.email=t@t commit -qm 'raced in' && git push -q origin main"\nstage = "before_push"\n`;
    const w = world({ "prompts/broker.njk": "v1\n", "app.ts": "1\n" }, race);
    const { shared } = w;
    write(shared, "app.ts", "2\n");
    transcript("sess-z", "jx7zzzzzzzzzzzzzzzzzzzzzzzzzzzzzz", [edit(shared, "app.ts", 20_000)]);
    const n = notifyPost();
    const r = await runPlan(await makePlan(shared, {}), { post: n.post });
    expect(r.reason).toBeUndefined();
    expect(w.originLog().split("\n").slice(0, 2)[1]).toBe("raced in");
    expect(n.wakes).toEqual([]);
  });
});
