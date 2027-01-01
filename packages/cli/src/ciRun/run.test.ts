// The runner end to end on this machine (LocalExecutor, no sandbox): a fixture repository whose ci.yml uses what
// codecast's and Union's do (needs, job outputs feeding an `if:`, a matrix, a local composite action, event and
// matrix conditions, a darwin job, a secret, verify reading needs.*.result), run for a push and for a pull request.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCiConfig, type CiConfig } from "@codecast/shared/contracts/ciConfig";
import { ownTempFolder } from "../test-helpers/ownTempFolder.js";
import { pollUntil } from "../test-helpers/pollUntil.js";
import { configFile, runCi } from "./command.js";
import { heldOpen, LocalExecutor, sh, sweepStaleHomes } from "./executor.js";
import { Masker, maskForms, mask } from "./mask.js";
import { CHECKOUT_OTHER_SCRIPT, runCommit } from "./run.js";
import { jobHash, parseCommandFile, runConclusion, runnerCpus, runnerName } from "./runRules.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "castci-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
ownTempFolder();

const CI_YML = `
name: CI
on:
  push: { branches: [main] }
  pull_request: { branches: [main] }
env:
  TOP: top
jobs:
  gate:
    runs-on: ubuntu-latest
    outputs:
      go: \${{ steps.g.outputs.go }}
    steps:
      - uses: actions/checkout@v4
      - id: g
        run: echo "go=true" >> "$GITHUB_OUTPUT"
  work:
    needs: gate
    if: needs.gate.outputs.go == 'true'
    runs-on: ubuntu-latest
    strategy:
      matrix:
        n: [1, 2]
    name: work (\${{ matrix.n }})
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/hello
        with:
          who: \${{ matrix.n }}
      - name: Env and secret
        run: test "$TOP" = top && test "$FROM_ACTION" = "hi-\${{ matrix.n }}" && echo "secret=$TOKEN" && echo "b64=$(printf %s "$TOKEN" | base64)"
        env:
          TOKEN: \${{ secrets.TOKEN }}
      - name: Install tmux
        run: exit 9
      - name: Fail on two
        if: matrix.n == 2
        run: exit 3
      - name: After a failure
        run: echo should-not-run
  pr-only:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - run: test "$(git rev-parse HEAD~1)" = "$BASE"
        env:
          BASE: \${{ github.event.pull_request.base.sha }}
      - run: 'echo "flaky, passed when run again: src/a.test.ts > now and then"'
      - run: 'echo "failed again when run once more: src/b.test.ts > broken"'
      # bun's package cache outlives the run's HOME, so a cut does not install into an empty one.
      - run: 'test -n "$BUN_INSTALL_CACHE_DIR" && case "$BUN_INSTALL_CACHE_DIR" in "$HOME"/*) exit 1;; esac'
      # A step that starts the installed cast in the run's HOME must not update the machine's own.
      - run: test "$CODECAST_NO_AUTO_UPDATE" = 1
  mac:
    runs-on: macos-15
    steps:
      - run: "true"
  verify:
    needs: [gate, work]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: '[ "\${{ needs.work.result }}" = failure ] && [ "\${{ needs.gate.result }}" = success ]'
`;

const ACTION = `
name: hello
inputs:
  who:
    default: nobody
runs:
  using: composite
  steps:
    - shell: bash
      run: echo "FROM_ACTION=hi-\${{ inputs.who }}" >> "$GITHUB_ENV"
`;

const SECRET = "s3cr3t-value-for-the-test";

function fixture(name = "repo"): { dir: string; base: string; head: string } {
  const dir = path.join(tmp, name);
  mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
  mkdirSync(path.join(dir, ".github", "actions", "hello"), { recursive: true });
  const g = (...a: string[]) => {
    const r = sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out;
  };
  g("init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "x\n");
  g("add", ".");
  g("commit", "-qm", "base");
  const base = g("rev-parse", "HEAD");
  writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), CI_YML);
  writeFileSync(path.join(dir, ".github", "actions", "hello", "action.yml"), ACTION);
  g("add", ".");
  g("commit", "-qm", "ci");
  return { dir, base, head: g("rev-parse", "HEAD") };
}

const config = (): CiConfig => {
  const p = parseCiConfig({ repository: "o/fixture", secrets: { TOKEN: { jobs: ["work"] } }, skip_steps: { "Install tmux": "the host has it" }, parallel_jobs: 2 });
  if ("problems" in p) throw new Error(p.problems.join("; "));
  return p.config;
};

async function run(event: "push" | "pull_request", f: ReturnType<typeof fixture>) {
  const masker = new Masker();
  masker.add("TOKEN", SECRET);
  const out = path.join(tmp, `out-${event}`);
  const r = await runCommit({
    repository: "o/fixture", sha: f.head, event, ...(event === "pull_request" ? { base: f.base, headRef: "feature" } : {}),
    source: path.join(f.dir, ".git"), out, id: `${f.head.slice(0, 12)}-${event === "push" ? "a1" : "b2"}`, host: "test-host", lane: "linux",
    config: config(), secrets: { TOKEN: SECRET }, executor: new LocalExecutor(config(), path.join(tmp, `home-${event}`)), masker,
  });
  return { r, out };
}

describe("a commit's CI, run from its own ci.yml", () => {
  const f = fixture();

  test("a push runs the lane's jobs in needs order, with outputs, matrix, composite actions and verify", async () => {
    // The PR job has no base on a push, so give the push its own fixture's first parent as before.
    const { r, out } = await run("push", f);
    if (!r.triggered) throw new Error(r.why);
    const v = r.verdict;
    expect(v.jobs.map((j) => [j.name, j.conclusion])).toEqual([
      ["gate", "success"],
      ["work.1", "success"],
      ["work.2", "failure"],
      ["pr-only", "skipped"],
      ["verify", "success"],
    ]);
    expect(v.status).toBe("completed");
    expect(v.conclusion).toBe("failure");
    expect(v.jobs.find((j) => j.name === "work.2")!.note).toBe("Fail on two: failed");
    const log = readFileSync(path.join(out, "jobs", "work.1.log"), "utf-8");
    expect(log).toContain("secret=***");
    expect(log).not.toContain(SECRET);
    expect(log).not.toContain(Buffer.from(SECRET).toString("base64").slice(4, 20));
    expect(log).toContain("Install tmux: left out (the host has it)");
    expect(readFileSync(path.join(out, "jobs", "work.2.log"), "utf-8")).not.toContain("should-not-run");
    // The darwin job belongs to the darwin lane's verdict, not this one.
    expect(v.jobs.some((j) => j.name === "mac")).toBe(false);
    expect(JSON.parse(readFileSync(path.join(out, "verdict.json"), "utf-8")).conclusion).toBe("failure");
  }, 60_000);

  test("a pull request runs on the merge of the head onto the base, and runs its PR-only job", async () => {
    const { r } = await run("pull_request", f);
    if (!r.triggered) throw new Error(r.why);
    expect(r.verdict.kind).toBe("landing");
    expect(r.verdict.jobs.find((j) => j.name === "pr-only")!.conclusion).toBe("success");
    // A test file that failed and passed when the job ran it once more is named on the job, green or not.
    expect(r.verdict.jobs.find((j) => j.name === "pr-only")!.note).toBe("flaky, passed when run again: src/a.test.ts > now and then; failed again when run once more: src/b.test.ts > broken");
  }, 60_000);
});

describe("the pieces", () => {
  test("a run's start removes HOMEs older than any live run, and leaves fresh ones and other folders", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "castci-sweep-"));
    const old = path.join(dir, "castci-home-old"), fresh = path.join(dir, "castci-home-fresh"), other = path.join(dir, "other-old");
    // A tree whose background rm died: removed where it is, not set aside again.
    const deadRm = path.join(dir, "castci-home-gone-trash-0a1b2c3d");
    for (const d of [old, fresh, other, deadRm]) mkdirSync(path.join(d, "cache"), { recursive: true });
    const hoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000);
    for (const d of [old, other, deadRm]) utimesSync(d, hoursAgo, hoursAgo);
    expect(sweepStaleHomes(dir).sort()).toEqual([deadRm, old].sort());
    expect([old, fresh, other].map((d) => existsSync(d))).toEqual([false, true, true]);
    await pollUntil(() => readdirSync(dir).sort().join() === ["castci-home-fresh", "other-old"].join(), "the stale trees to be deleted");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a run's start removes a tree already set aside at once, unless a process still holds it open", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "castci-sweep-"));
    const deadRm = path.join(dir, "castci-home-a-trash-0a1b2c3d"), held = path.join(dir, "castci-home-b-trash-1a2b3c4d"), live = path.join(dir, "castci-home-live");
    for (const d of [deadRm, held, live]) mkdirSync(path.join(d, "cache"), { recursive: true });
    const holder = Bun.spawn(["sleep", "60"], { cwd: path.join(held, "cache") });
    try {
      await pollUntil(() => heldOpen([held]).has(held), "the holder to have its cwd in the tree");
      expect(sweepStaleHomes(dir)).toEqual([deadRm]);
      await pollUntil(() => !existsSync(deadRm), "the unheld tree to be deleted");
      expect([held, live].map((d) => existsSync(d))).toEqual([true, true]);
    } finally {
      holder.kill("SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a run killed before dispose() still has its HOME removed once its process is gone", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "castci-home-reaptest-"));
    mkdirSync(path.join(home, "cache"), { recursive: true });
    const script = `const { reapWhenGone } = await import(${JSON.stringify(path.join(import.meta.dir, "executor.ts"))}); reapWhenGone(process.pid, process.argv[1]); console.log("armed"); setInterval(() => {}, 1000);`;
    const run = Bun.spawn([process.execPath, "-e", script, home], { stdout: "pipe", env: { ...process.env } });
    const reader = run.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("armed");
    expect(existsSync(home)).toBe(true);
    run.kill("SIGKILL");
    await run.exited;
    await pollUntil(() => !existsSync(home), "the killed run's HOME to be removed");
  });

  // The CLI release's finalize runs under `cast run --host`, inside a systemd scope its host runner stops as the command exits.
  const scopeEnv = { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.()}` };
  const userScopes = process.platform === "linux" && sh("systemd-run", ["--user", "--scope", "-q", "--", "true"], { env: scopeEnv }).code === 0;
  test.skipIf(!userScopes)("a tree set aside inside a systemd scope is still deleted when the scope is stopped as the run ends", async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), "castci-home-scopetest-"));
    // Enough files that its rm is still running when the scope stops.
    for (let i = 0; i < 400; i++) {
      mkdirSync(path.join(home, `d${i}`));
      for (let j = 0; j < 200; j++) writeFileSync(path.join(home, `d${i}`, `f${j}`), "");
    }
    const unit = `castci-scopetest-${process.pid}`;
    const script = `const { removeInBackground } = await import(${JSON.stringify(path.join(import.meta.dir, "executor.ts"))}); removeInBackground(process.argv[1]);`;
    const r = sh("systemd-run", ["--user", "--scope", "-q", `--unit=${unit}`, "--", process.execPath, "-e", script, home], { env: scopeEnv });
    sh("systemctl", ["--user", "stop", `${unit}.scope`], { env: scopeEnv });
    sh("systemctl", ["--user", "reset-failed", `${unit}.scope`], { env: scopeEnv });
    expect(r.code).toBe(0);
    expect(existsSync(home)).toBe(false);
    const parent = path.dirname(home), base = path.basename(home);
    await pollUntil(() => !readdirSync(parent).some((n) => n.startsWith(`${base}-trash-`)), "the set-aside tree to be deleted");
  }, 60_000);

  test("a runner removes the temp HOME it made, and keeps one it was handed", () => {
    const made = new LocalExecutor(config());
    expect(existsSync(made.home)).toBe(true);
    made.dispose();
    expect(existsSync(made.home)).toBe(false);
    const handed = mkdtempSync(path.join(os.tmpdir(), "castci-handed-"));
    new LocalExecutor(config(), handed).dispose();
    expect(existsSync(handed)).toBe(true);
    rmSync(handed, { recursive: true, force: true });
  });

  test("a runner's trees leave its path at once and are deleted after, so the run never waits on them", async () => {
    const made = new LocalExecutor(config());
    const madeWork = path.join(made.home, "work", "r");
    mkdirSync(madeWork, { recursive: true });
    made.cleanup(path.join(made.home, "work"));
    expect(existsSync(madeWork)).toBe(true);
    made.dispose();
    expect(existsSync(made.home)).toBe(false);
    const parent = path.dirname(made.home), base = path.basename(made.home);
    await pollUntil(() => !readdirSync(parent).some((n) => n.startsWith(`${base}-trash-`)), "the moved-aside HOME to be deleted");

    const handed = mkdtempSync(path.join(os.tmpdir(), "castci-handed-"));
    const work = path.join(handed, "work");
    for (let i = 0; i < 50; i++) { mkdirSync(path.join(work, `d${i}`), { recursive: true }); writeFileSync(path.join(work, `d${i}`, "f"), "x"); }
    new LocalExecutor(config(), handed).cleanup(work);
    expect(existsSync(work)).toBe(false);
    await pollUntil(() => readdirSync(handed).length === 0, "the moved-aside work tree to be deleted");
    rmSync(handed, { recursive: true, force: true });
  });

  test("GITHUB_OUTPUT and GITHUB_ENV files, heredocs included", () => {
    expect(parseCommandFile("a=1\nb<<EOF\nx\ny\nEOF\nc=z=w\n")).toEqual({ a: "1", b: "x\ny", c: "z=w" });
  });

  test("a counted job failing only because a need was infra makes the run infra, never red", () => {
    const j = (job: string, conclusion: any, counts = true) => ({ job, name: job, counts, conclusion, seconds: 0, failing: [] });
    expect(runConclusion([j("a", "infra"), j("verify", "failure")], (job) => job === "verify")).toBe("infra");
    expect(runConclusion([j("a", "failure"), j("verify", "failure")], () => false)).toBe("failure");
    expect(runConclusion([j("a", "failure", false), j("verify", "success")], () => false)).toBe("success");
  });

  test("verdict job names keep the contract's characters", () => {
    expect(runnerName("test-cli", { part: "1/3" }, true)).toBe("test-cli.1-3");
    expect(runnerName("typecheck", { key: "web", programs: "web" }, true)).toBe("typecheck.web-web");
    expect(runnerName("lint", {}, false)).toBe("lint");
  });

  test("a secret is masked in its parts and encodings", () => {
    const url = "postgresql://role:pa55word-xyz@127.0.0.1:5440/db?sslmode=disable";
    const forms = maskForms({ DATABASE_URL: url, KEY: SECRET });
    expect(mask(`u=${url} pw=pa55word-xyz enc=${encodeURIComponent(SECRET)} hex=${Buffer.from(SECRET).toString("hex")}`, forms)).toBe("u=*** pw=*** enc=*** hex=***");
    expect(maskForms({ REGION: "us-west-2" }, (n) => n === "REGION")).toEqual([]);
  });

  test("a mirrored job's hash is Union's: its definition with keys sorted", () => {
    expect(jobHash({ b: 1, a: { d: 2, c: 3 } })).toBe(jobHash({ a: { c: 3, d: 2 }, b: 1 }));
    expect(jobHash({ a: 1 })).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe("runnerCpus", () => {
  test("splits the host's cores evenly between a run's concurrent runners, none shared", () => {
    expect([0, 1, 2, 3].map((r) => runnerCpus(r, 4, 16))).toEqual(["0-3", "4-7", "8-11", "12-15"]);
    expect(runnerCpus(2, 3, 16)).toBe("10-14");
  });
  test("on a host with hyperthreads each runner gets whole cores, both siblings, never a core another runner uses", () => {
    // Eight cores, siblings n and n+8 (EC2's numbering): four runners of four vCPUs take two cores each.
    const cores = Array.from({ length: 8 }, (_, i) => [i, i + 8]);
    expect([0, 1, 2, 3].map((r) => runnerCpus(r, 4, cores))).toEqual(["0,1,8,9", "2,3,10,11", "4,5,12,13", "6,7,14,15"]);
    // A share that is not whole cores falls back to consecutive CPUs.
    expect(runnerCpus(1, 3, cores)).toBe("5-9");
  });
  test("a single runner, or more runners than cores, keeps the whole host", () => {
    expect(runnerCpus(0, 1, 16)).toBeUndefined();
    expect(runnerCpus(0, 8, 4)).toBeUndefined();
  });
});

describe("cast ci run into a verdict directory a run already used", () => {
  test("the second run's logs hold only its own lines", async () => {
    const f = fixture("repo-again");
    const toml = path.join(tmp, "ci.toml");
    writeFileSync(toml, 'repository = "o/fixture"\nparallel_jobs = 2\n[skip_steps]\n"Install tmux" = "the host has it"\n[secrets.TOKEN]\njobs = ["work"]\n');
    const out = path.join(tmp, "out-again");
    const deps = { readVault: async () => ({}), record: async () => ({ written: false }), repositoryOf: () => "o/fixture", log: () => {} };
    const opts = { repo: f.dir, unsandboxed: true, out, record: false, config: toml, os: "linux" as const };
    await runCi(f.head, opts, deps);
    await runCi(f.head, opts, deps);
    const log = readFileSync(path.join(out, "jobs", "work.1.log"), "utf-8");
    expect(log.match(/##\[group\]codecast CI:/g)?.length).toBe(1);
  }, 120_000);
});

describe("a GitHub token the run was started with", () => {
  const f = fixture("repo-given");
  const yml = path.join(".github", "workflows", "given.yml");
  writeFileSync(path.join(f.dir, yml), `
on: workflow_dispatch
jobs:
  use:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: |
          test "$T" = ghs_given
          git config --get http.https://github.com/.extraheader | grep -q "$(printf 'x-access-token:ghs_given' | base64)"
          echo "began with $T"
          echo "NEXT=gh""s_later" >> "$GITHUB_ENV"
        env:
          T: \${{ github.token }}
      - run: echo "goes on with $N"; test "$N" = ghs_later
        env:
          N: \${{ env.NEXT || github.token }}
`);
  sh("git", ["-C", f.dir, "add", "."]);
  sh("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "given"]);
  const toml = path.join(tmp, "given.toml");
  writeFileSync(toml, `repository = "o/fixture"
[secrets.KEY]
vault = "app-key"
jobs = []
[secrets.OTHER]
vault = "other"
jobs = []
[secrets.GITHUB_TOKEN]
github_app = { id = 1, installation = 2, key_secret = "KEY", given = "FIXTURE_TOKEN" }
jobs = ["use"]
`);
  const run = async (token?: string, config = toml) => {
    const out = path.join(tmp, `out-given-${token ? "yes" : "no"}`);
    let read: string[] = [];
    const said: string[] = [];
    const deps = { readVault: async (names: string[]) => { read = names; return {}; }, record: async () => ({ written: false }), repositoryOf: () => "o/fixture", log: (l: string) => void said.push(l) };
    const prev = process.env.FIXTURE_TOKEN;
    if (token) process.env.FIXTURE_TOKEN = token; else delete process.env.FIXTURE_TOKEN;
    try {
      const code = await runCi("HEAD", { repo: f.dir, unsandboxed: true, out, config, os: "linux", workflow: yml, event: "workflow_dispatch" } as any, deps);
      return { code, read, out, said: said.join("\n") };
    } finally {
      if (prev === undefined) delete process.env.FIXTURE_TOKEN; else process.env.FIXTURE_TOKEN = prev;
    }
  };

  test("without one the App's key is read from the vault, and a run without the key stops", async () => {
    const r = await run();
    expect(r.read.sort()).toEqual(["app-key", "other"]);
    expect(r.said).not.toContain("was given its GitHub token");
    expect(r.code).not.toBe(0);
  }, 60_000);

  test("with one the job uses it, the key is not read, and no log shows it or the one a step put in its place", async () => {
    const r = await run("ghs_given");
    const log = readFileSync(path.join(r.out, "jobs", "use.log"), "utf-8");
    expect({ code: r.code, log: r.code ? log : "" }).toEqual({ code: 0, log: "" });
    expect(r.read).toEqual(["other"]);
    expect(r.said).toContain("FIXTURE_TOKEN: this run was given its GitHub token; KEY is not read");
    expect(r.said).not.toContain("ghs_");
    expect(log).toMatch(/began with \*+\n[^]*goes on with \*+/);
    expect(log).not.toContain("ghs_");
  }, 60_000);

  test("a given variable cannot name the App key in the host environment", async () => {
    const collision = path.join(tmp, "given-key.toml");
    writeFileSync(collision, readFileSync(toml, "utf8").replaceAll("KEY", "FIXTURE_TOKEN"));
    const r = await run("ghs_given", collision);
    expect(r.read.sort()).toEqual(["app-key", "other"]);
    expect(r.said).not.toContain("was given its GitHub token");
    expect(r.code).not.toBe(0);
  });

  test("a secret excluded from the job cannot supply github.token, even with a matching name", async () => {
    const sha = sh("git", ["-C", f.dir, "rev-parse", "HEAD"]).out;
    for (const sandboxed of [false, true]) {
      const cfg = configFile(toml);
      cfg.secrets.GITHUB_TOKEN!.github_app!.given = "OTHER";
      const executor = new LocalExecutor(cfg);
      // Exercise the sandbox's credential policy with a local fixture checkout.
      Object.defineProperty(executor, "sandboxed", { value: sandboxed });
      const result = await runCommit({
        repository: "o/fixture", sha, event: "workflow_dispatch", workflow: yml,
        source: path.join(f.dir, ".git"), out: path.join(tmp, `collision-${sandboxed}`),
        id: `${sha.slice(0, 12)}-collision`, host: "test-host", lane: "linux",
        config: cfg, secrets: { OTHER: "ghs_given" }, executor, masker: new Masker(),
        given: sandboxed ? new Map([["OTHER", "ghs_given"]]) : undefined,
      }).finally(() => executor.dispose());
      if (!result.triggered) throw new Error(result.why);
      expect(result.verdict.jobs[0]?.note).toContain("GitHub App key KEY is not on this host");
    }
  });

  test("given names a variable", () => {
    const p = parseCiConfig({ secrets: { K: { vault: "k" }, T: { github_app: { id: 1, installation: 2, key_secret: "K", given: "not a name" } } } });
    expect("problems" in p && p.problems).toContain("secrets.T.github_app.given must be a variable name");
  });
});

describe("a landing run's runner config", () => {
  test("its verdict says whether ci.toml at its base, which it ran under, is its sha's own", async () => {
    const f = fixture("repo-config");
    const g = (...a: string[]) => sh("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).out;
    mkdirSync(path.join(f.dir, ".codecast"), { recursive: true });
    writeFileSync(path.join(f.dir, ".codecast", "ci.toml"), 'repository = "o/fixture"\nparallel_jobs = 2\n');
    g("add", ".");
    g("commit", "-qm", "ci.toml");
    const changed = g("rev-parse", "HEAD");
    const deps = { readVault: async () => ({}), record: async () => ({ written: false }), repositoryOf: () => "o/fixture", log: () => {} };
    const sameConfig = async (sha: string, base: string, name: string) => {
      const out = path.join(tmp, `out-config-${name}`);
      await runCi(sha, { repo: f.dir, unsandboxed: true, out, record: false, os: "linux", event: "pull_request", base, landing: "feature" }, deps);
      return JSON.parse(readFileSync(path.join(out, "verdict.json"), "utf-8")).same_config;
    };
    // Neither tree has a ci.toml: one config. The tip adds one its base lacks: the run was made under another.
    expect(await sameConfig(f.head, f.base, "same")).toBe(true);
    expect(await sameConfig(changed, f.head, "changed")).toBe(false);
  }, 120_000);
});

describe("what a run will not trust from the commit", () => {
  test("a job id outside GitHub's rule (one that could reach outside the log directory) is refused", async () => {
    const { badJobIds } = await import("./runRules.js");
    expect(badJobIds(["test", "test-web", "_x", "a_b-2"])).toEqual([]);
    expect(badJobIds(["../etc/passwd", "a/b", "1job", "", "x y"])).toEqual(["../etc/passwd", "a/b", "1job", "", "x y"]);
  });

  test("checkout config that would make the runner's git run a command is found", async () => {
    const { plantedGitConfig } = await import("./executor.js");
    expect(plantedGitConfig(["core.repositoryformatversion", "core.bare", "remote.origin.url", "remote.origin.fetch", "extensions.worktreeconfig"])).toEqual([]);
    expect(plantedGitConfig(["core.fsmonitor", "filter.x.smudge", "diff.y.textconv", "alias.st", "include.path", "includeIf.gitdir:/x.path", "credential.helper", "core.sshCommand"]).length).toBe(8);
  });
});

describe("a hand-written job follows the commit's ci.yml", () => {
  test("a step standing in for a ci.yml step that the commit removed is left out; others stay", async () => {
    const { mirroredSteps } = await import("./runRules.js");
    const steps = [
      { name: "Install", run: "bun install", ci: "Install dependencies" },
      { name: "Tripwires", run: "bun tripwires", ci: "Agent tripwires" },
      { name: "Ours only", run: "./extra.sh" },
    ];
    const job = { steps: [{ name: "Install dependencies" }, { name: "CI checks" }] };
    const { kept, dropped } = mirroredSteps(steps, job);
    expect(kept.map((s) => s.name)).toEqual(["Install", "Ours only"]);
    expect(dropped.map((s) => s.name)).toEqual(["Tripwires"]);
  });
});

describe("a dispatched workflow (a release), run with its inputs", () => {
  const RELEASE_YML = `
name: Release
on:
  workflow_dispatch:
    inputs:
      dry_run: { type: boolean, default: false }
      source_commit: { type: string, default: "" }
jobs:
  build:
    if: github.ref == 'refs/heads/main' || inputs.dry_run
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: \${{ inputs.source_commit || github.sha }}
      - name: Inputs and event
        run: |
          set -euo pipefail
          test "\${{ github.event_name }}" = workflow_dispatch
          test "\${{ inputs.dry_run }}" = true
          test "$(git rev-parse HEAD)" = "\${{ inputs.source_commit }}"
          test "$(git remote get-url origin)" = https://github.com/o/fixture.git
      - name: Publish
        if: \${{ !inputs.dry_run }}
        run: exit 7
`;
  const f = fixture("dispatch");
  const g = (...a: string[]) => sh("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).out;
  writeFileSync(path.join(f.dir, ".github", "workflows", "release.yml"), RELEASE_YML);
  g("add", ".");
  g("commit", "-qm", "release workflow");
  const tip = g("rev-parse", "HEAD");

  const dispatch = async (inputs: Record<string, string>) => {
    const cfg = parseCiConfig({ repository: "o/fixture" });
    if ("problems" in cfg) throw new Error(cfg.problems.join("; "));
    const out = path.join(tmp, `out-dispatch-${Object.keys(inputs).join("-")}`);
    return runCommit({
      repository: "o/fixture", sha: tip, event: "workflow_dispatch", workflow: ".github/workflows/release.yml", inputs,
      source: path.join(f.dir, ".git"), out, id: `${tip.slice(0, 12)}-d1`, host: "test-host", lane: "linux",
      config: cfg.config, secrets: {}, executor: new LocalExecutor(cfg.config, path.join(tmp, "home-dispatch")), masker: new Masker(),
    });
  };

  test("the workflow's own file runs on workflow_dispatch with typed inputs, its checkout step moving to the source and GitHub as its origin", async () => {
    const r = await dispatch({ dry_run: "true", source_commit: f.head });
    if (!r.triggered) throw new Error(r.why);
    expect(r.verdict.jobs.map((j) => [j.name, j.conclusion])).toEqual([["build", "success"]]);
    expect(r.verdict.kind).toBe("main");
  }, 60_000);

  test("an input the workflow does not declare is the runner's refusal, never a run", async () => {
    const r = await dispatch({ dry_run: "true", publish_everything: "yes" });
    if (!r.triggered) throw new Error(r.why);
    expect(r.verdict.conclusion).toBe("infra");
  }, 60_000);
});

describe("an infra run under a lease goes again once on another host", () => {
  // A job the runner cannot run (an action it does not know) makes the run infra, the runner's failure.
  const INFRA_YML = "name: CI\non:\n  push: { branches: [main] }\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: someone/unknown-action@v1\n";

  // A green job whose verdict the store then refuses: the runner throws after the run, as a host's broken upload does.
  const GREEN_YML = "name: CI\non:\n  push: { branches: [main] }\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n";

  async function leaseRun(attempt: number, o: { tag?: string; yml?: string; storeFails?: boolean; posts?: string[]; byHand?: boolean } = {}) {
    const name = `requeue${o.tag ?? ""}-${attempt}`;
    const dir = path.join(tmp, name);
    mkdirSync(path.join(dir, ".github", "workflows"), { recursive: true });
    const g = (...a: string[]) => sh("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).out;
    g("init", "-q", "-b", "main");
    writeFileSync(path.join(dir, ".github", "workflows", "ci.yml"), o.yml ?? INFRA_YML);
    g("add", ".");
    g("commit", "-qm", "ci");
    const sha = g("rev-parse", "HEAD");
    const toml = path.join(dir, "..", `${name}.ci.toml`);
    writeFileSync(toml, 'repository = "o/fixture"\n');
    const out = path.join(tmp, `${name}-out`);
    const posts = o.posts ?? [];
    const recorded: string[] = [];
    const home = path.join(tmp, `${name}-home`);
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      const code = await runCi(sha, { repo: dir, unsandboxed: true, out, config: toml, os: "linux", ...(o.byHand ? {} : { lease: `${sha.slice(0, 12)}-abc`, attempt }) }, {
        readVault: async () => ({}), repositoryOf: () => "o/fixture", log: () => {},
        // A heartbeat records the in-progress verdict (logs: false); only the finished one carries its logs.
        record: async (file, r) => {
          if (!r.logs) return { written: true };
          if (o.storeFails) throw new Error("log upload returned no id");
          recorded.push(file);
          return { written: true };
        },
        post: async (route, body) => { posts.push(`${route.split("/").pop()} ${body.conclusion ?? ""}`.trim()); return {}; },
      });
      return { code, posts, recorded, out, sha, home };
    } finally {
      process.env.HOME = prev;
    }
  }

  test("the first attempt gives the lease back unrecorded, sets its directory aside and leaves the sha to other hosts", async () => {
    const { code, posts, recorded, out, sha, home } = await leaseRun(1);
    expect(code).toBe(2);
    expect(posts.filter((p) => p !== "heartbeat")).toEqual(["release"]);
    expect(recorded).toEqual([]);
    expect(readdirSync(path.dirname(out)).some((n) => n.startsWith(`${path.basename(out)}.infra-`))).toBe(true);
    expect(existsSync(path.join(home, ".codecast", "ci-pool", "avoid", `${sha}-linux`))).toBe(true);
  }, 60_000);

  test("the retry records infra and finishes the lease", async () => {
    const { code, posts, recorded, out } = await leaseRun(2);
    expect(code).toBe(2);
    expect(posts.filter((p) => p !== "heartbeat")).toEqual(["finish infra"]);
    expect(recorded).toEqual([path.join(out, "verdict.json")]);
    expect(JSON.parse(readFileSync(path.join(out, "verdict.json"), "utf-8")).conclusion).toBe("infra");
  }, 60_000);

  test("a runner that throws on the first attempt gives the lease back the same way, rather than ending it infra", async () => {
    const { code, posts, recorded, out, sha, home } = await leaseRun(1, { tag: "-throw", yml: GREEN_YML, storeFails: true });
    expect(code).toBe(2);
    expect(posts.filter((p) => p !== "heartbeat")).toEqual(["release"]);
    expect(recorded).toEqual([]);
    expect(readdirSync(path.dirname(out)).some((n) => n.startsWith(`${path.basename(out)}.infra-`))).toBe(true);
    expect(existsSync(path.join(home, ".codecast", "ci-pool", "avoid", `${sha}-linux`))).toBe(true);
  }, 60_000);

  test("a runner that throws on the retry still ends the lease infra and fails", async () => {
    const posts: string[] = [];
    await expect(leaseRun(2, { tag: "-throw", yml: GREEN_YML, storeFails: true, posts })).rejects.toThrow("log upload returned no id");
    expect(posts.filter((p) => p !== "heartbeat")).toEqual(["finish infra"]);
  }, 60_000);

  test("a run by hand the store refuses still says how the commit did", async () => {
    const { code, recorded, out } = await leaseRun(1, { tag: "-hand", yml: GREEN_YML, storeFails: true, byHand: true });
    expect(code).toBe(0);
    expect(recorded).toEqual([]);
    expect(JSON.parse(readFileSync(path.join(out, "verdict.json"), "utf-8")).conclusion).toBe("success");
  }, 60_000);
});

describe("a checkout of another repository at a path (a release's private dependency)", () => {
  // A fake git on PATH records what the step asked for, so this never reaches GitHub.
  const fake = (name: string) => {
    const bin = path.join(tmp, `fakegit-${name}`);
    mkdirSync(bin, { recursive: true });
    const log = path.join(bin, "log");
    writeFileSync(path.join(bin, "git"), `#!/bin/bash
echo "ARGS $*" >> ${JSON.stringify(log)}
if [ "$3" = fetch ]; then
  echo "SSH $GIT_SSH_COMMAND" >> ${JSON.stringify(log)}
  k="$(echo "$GIT_SSH_COMMAND" | sed -n 's/.*-i \\([^ ]*\\).*/\\1/p')"
  [ -n "$k" ] && { echo "KEY $(cat "$k")" >> ${JSON.stringify(log)}; echo "MODE $(stat -c %a "$k" 2>/dev/null || stat -f %Lp "$k")" >> ${JSON.stringify(log)}; echo "HOSTS $(cat "$(dirname "$k")/known_hosts")" >> ${JSON.stringify(log)}; echo "$k" > ${JSON.stringify(log)}.keypath; }
fi
[ "$3" = rev-parse ] && echo abc123
exit 0
`, { mode: 0o755 });
    return { bin, log };
  };
  const runStep = (bin: string, env: Record<string, string>) =>
    sh("bash", ["-c", CHECKOUT_OTHER_SCRIPT], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CHECKOUT_KNOWN_HOSTS: "github.com ssh-ed25519 KEY", CHECKOUT_REF: "", CHECKOUT_SSH_KEY: "", ...env } });

  test("with a deploy key: ssh to GitHub with the key in a 0600 file, GitHub's host key only, at the ref, and the key gone after", () => {
    const { bin, log } = fake("ssh");
    const dest = path.join(tmp, "co-ssh", ".dep");
    const r = runStep(bin, { CHECKOUT_REPOSITORY: "ashot/imsg", CHECKOUT_PATH: dest, CHECKOUT_REF: "1d93aec", CHECKOUT_SSH_KEY: "-----KEY-----" });
    expect(r.code).toBe(0);
    const text = readFileSync(log, "utf-8");
    expect(text).toContain(`ARGS -C ${dest} fetch -q --depth 1 git@github.com:ashot/imsg.git 1d93aec`);
    expect(text).toContain(`ARGS -C ${dest} checkout -q --detach FETCH_HEAD`);
    expect(text).toContain("ssh -F /dev/null -i ");
    expect(text).toContain("IdentitiesOnly=yes");
    expect(text).toContain("StrictHostKeyChecking=yes");
    expect(text).toContain("KEY -----KEY-----");
    expect(text).toContain("MODE 600");
    expect(text).toContain("HOSTS github.com ssh-ed25519 KEY");
    expect(existsSync(readFileSync(`${log}.keypath`, "utf-8").trim())).toBe(false);
  });

  test("without a key: https, at the default branch", () => {
    const { bin, log } = fake("https");
    const dest = path.join(tmp, "co-https", "dep");
    expect(runStep(bin, { CHECKOUT_REPOSITORY: "o/public", CHECKOUT_PATH: dest }).code).toBe(0);
    expect(readFileSync(log, "utf-8")).toContain(`fetch -q --depth 1 https://github.com/o/public.git HEAD`);
  });

  const WITH_DEP = (p: string) => `
name: Release
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/checkout@v4
        with:
          repository: o/dep
          path: ${p}
`;
  test.each([["../outside", "leaves"], [".", "is"]])("a path %s (outside the workspace, or its root) is the runner's refusal, before anything runs", async (p, tag) => {
    const f = fixture(`dep-path-${tag}`);
    const g = (...a: string[]) => sh("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a]).out;
    writeFileSync(path.join(f.dir, ".github", "workflows", "dep.yml"), WITH_DEP(p));
    g("add", ".");
    g("commit", "-qm", "dep workflow");
    const tip = g("rev-parse", "HEAD");
    const cfg = parseCiConfig({ repository: "o/fixture" });
    if ("problems" in cfg) throw new Error(cfg.problems.join("; "));
    const r = await runCommit({
      repository: "o/fixture", sha: tip, event: "workflow_dispatch", workflow: ".github/workflows/dep.yml", inputs: {},
      source: path.join(f.dir, ".git"), out: path.join(tmp, `out-dep-path-${tag}`), id: `${tip.slice(0, 12)}-dp${tag}`, host: "test-host", lane: "linux",
      config: cfg.config, secrets: {}, executor: new LocalExecutor(cfg.config, path.join(tmp, `home-dep-path-${tag}`)), masker: new Masker(),
    });
    if (!r.triggered) throw new Error(r.why);
    expect(r.verdict.conclusion).toBe("infra");
  }, 60_000);
});
