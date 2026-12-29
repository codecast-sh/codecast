import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Each test makes repositories and runs a whole deploy, which a busy machine takes more than bun's five seconds for.
setDefaultTimeout(30_000);

// Runs the real deploy.sh in a throwaway repository, with stand-ins on PATH for everything that would leave it.
const REPO = join(import.meta.dir, "..", "..", "..");
const made: string[] = [];
afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

const schemaWith = (held: boolean) => JSON.stringify({ tables: ["users", ...(held ? ["data_sync_held"] : [])].map((tableName) => ({ tableName })) });

// The stand-in prod, a process of its own because deploy() blocks this one. The first path segment names a file: while it
// exists, prod has the held list.
let prodUrl = "";
let prodServer: ReturnType<typeof Bun.spawn> | undefined;
beforeAll(async () => {
  const server = Bun.spawn([process.execPath, "-e", `
    const { existsSync } = require("node:fs");
    const [without, having] = ${JSON.stringify([schemaWith(false), schemaWith(true)])};
    const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
      const held = existsSync(decodeURIComponent(new URL(req.url).pathname.split("/")[1]));
      const { path } = await req.json();
      return Response.json({ status: "success", value: path.endsWith("getSchemas") ? { active: held ? having : without } : [] });
    } });
    console.log(s.port);
  `], { stdout: "pipe" });
  prodServer = server;
  const { value } = await server.stdout.getReader().read();
  prodUrl = `http://127.0.0.1:${new TextDecoder().decode(value).trim()}`;
});
afterAll(() => prodServer?.kill());

/** `during` is what happens while the typecheck runs, as shell run in a second clone. `passed` is the commit Land says its
 *  CI passed, and `dirty` leaves an uncommitted backend file in the tree. With `signInHangs`, cast never says who is signed
 *  in, and the key comes from the vault. With `tree` and `prod`, the real diff and held list check run, on a schema with
 *  or without the held list and a stand-in prod that has it, lacks it, cannot be read, or gets it during the typecheck;
 *  `moduleThrows` puts a module in the tree that fails to load, so the diff cannot read the tree. `folder` is where the
 *  checkout stands, `args` what the script is called with, and `env` what is added to its environment. With `upstream`
 *  (a string is how its address ends)
 *  the checkout fetches codecast-sh/codecast, whose line `cast repo lease` grants or, with `lease: "refused"`, refuses, or
 *  with `"lost"` takes back during the push, stopping the script as the real one does (`"killed"`: with a SIGKILL, which
 *  no trap sees; `"orphaned"`: by a SIGKILL of the lease's own process) and then waiting long enough for a push left behind to finish. That push is a child of npx's child, and
 *  every process lookup fails; `leased` is how it was asked for. The first `kills` pushes die of `signal`, and with `fails` every one ends on an error, and `meanwhile` runs in another checkout in the wait before a killed one is sent again (`$WORK` is this one); `pushes` counts them all. `said` is the call it made to the Convex CLI. */
function deploy(during: string, o: { passed?: "head" | "other"; dirty?: boolean; signInHangs?: boolean; tree?: "has" | "lacks"; prod?: "has" | "lacks" | "unreadable" | "gets it"; moduleThrows?: boolean; folder?: string; args?: string[]; upstream?: boolean | string; lease?: "granted" | "refused" | "lost" | "killed" | "orphaned"; env?: Record<string, string>; kills?: number; signal?: "TERM" | "KILL"; fails?: boolean; meanwhile?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deploy-fresh-"));
  made.push(dir);
  const [work, other, bin, pushed] = [o.folder ?? "work", "other", "bin", "pushed"].map((n) => join(dir, n)) as [string, string, string, string];
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    DEPLOY_NO_INTERACTIVE: "1", CONVEX_FRESHNESS_REMOTE: "origin", CAST_SHIP: "1",
    CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:9", CONVEX_SELF_HOSTED_ADMIN_KEY: "stand-in",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  const origin = o.upstream ? "codecast-sh/codecast.git" : "origin.git";
  if (o.upstream) delete env.CONVEX_FRESHNESS_REMOTE;
  Object.assign(env, o.env);
  git(dir, "init", "-q", "--bare", "-b", "main", origin);
  git(dir, "clone", "-q", join(dir, origin), work);
  git(work, "checkout", "-q", "-B", "main");
  if (typeof o.upstream === "string") git(work, "remote", "set-url", "origin", join(dir, "codecast-sh") + o.upstream);
  for (const f of ["packages/convex/deploy.sh", "scripts/convex-base-remote.sh", "scripts/convex-prod-env.sh"]) {
    mkdirSync(join(work, f, ".."), { recursive: true });
    cpSync(join(REPO, f), join(work, f));
  }
  const onProd = join(dir, "on-prod");
  if (o.prod) {
    for (const f of ["held-list.ts", "prod-diff.ts"]) {
      mkdirSync(join(work, "packages/convex/scripts"), { recursive: true });
      cpSync(join(import.meta.dir, f), join(work, "packages/convex/scripts", f));
    }
    mkdirSync(join(work, "packages/convex/convex"), { recursive: true });
    writeFileSync(join(work, "packages/convex/convex/schema.ts"), `export default { export: () => ${JSON.stringify(schemaWith(o.tree === "has"))} };\n`);
    if (o.moduleThrows) writeFileSync(join(work, "packages/convex/convex/broken.ts"), `throw new Error("does not load");\n`);
    if (o.prod === "has") writeFileSync(onProd, "");
    if (o.prod !== "unreadable") env.CONVEX_SELF_HOSTED_URL = `${prodUrl}/${encodeURIComponent(onProd)}`;
    if (o.prod === "gets it") during = `touch '${onProd}'; ${during}`;
    env.CAST_PUSH_CHANGES_FILE = join(dir, "changes.json");
  }
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(dir, "clone", "-q", join(dir, origin), "other");
  mkdirSync(bin);
  const shim = (name: string, body: string) => { writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  const checked = join(dir, "checked");
  if (o.passed) env.CAST_LANDING_CI_SHA = o.passed === "head" ? git(work, "rev-parse", "HEAD").toString().trim() : "0".repeat(40);
  // A link to a folder among the untracked files, as a worktree's node_modules is, has no content to hash.
  if (o.kills) { mkdirSync(join(work, "packages/shared"), { recursive: true }); symlinkSync(bin, join(work, "packages/shared/node_modules")); }
  if (o.dirty) { mkdirSync(join(work, "packages/convex/convex"), { recursive: true }); writeFileSync(join(work, "packages/convex/convex/x.ts"), "export {}\n"); }
  shim("bun", `case "$1" in scripts/typecheck.ts) touch '${checked}'; cd '${other}' && { ${during}; } ;; ${o.prod ? `*) exec '${process.execPath}' "$@" ;;` : ""} esac`);
  const pushing = join(dir, "pushing");
  const deep = o.lease === "lost" || o.lease === "killed" || o.lease === "orphaned";
  shim("npx", deep ? "push-1; :" : `echo x >> '${pushed}.count'; [ "$(wc -l < '${pushed}.count')" -le ${o.kills ?? 0} ] && kill -${o.signal ?? "TERM"} $$; ${o.fails ? "exit 1; " : ""}echo "$@" > '${pushed}'; echo "$NODE_OPTIONS|$CONVEX_DEPLOY_ALL_FILES" > '${pushed}.filter'`);
  shim("push-1", "push-2; :");
  shim("push-2", `trap '' TERM; touch '${pushing}'; sleep 2; touch '${pushed}'`);
  if (o.kills) shim("sleep", `[ "$1" = 20 ] || exec /bin/sleep "$@"; cd '${other}' && WORK='${work}' && { ${o.meanwhile ?? "true"}; }`);
  for (const lookup of ["pgrep", "ps"]) shim(lookup, "exit 1");
  const leased = join(dir, "leased");
  const lose = `while [ "$1" != -- ]; do shift; done; shift; "$@" & while [ ! -e '${pushing}' ] && kill -0 $!; do sleep 0.05; done; ${o.lease === "orphaned" ? "kill -KILL $$" : `kill -${o.lease === "killed" ? "KILL" : "TERM"} $!`}; wait $!; code=$?; sleep 3; exit $code`;
  if (o.signInHangs) delete env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  shim("cast", o.signInHangs ? `case "$1 $2" in "teams members") sleep 20 ;; "vault run") while [ "$1" != -- ]; do shift; done; shift; CONVEX_SELF_HOSTED_ADMIN_KEY=stand-in exec "$@" ;; esac`
    : `[ "$1 $2" = "repo lease" ] || exit 0\necho "$@" >> '${leased}'\n${o.lease === "refused" ? "exit 75" : deep ? lose : 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"'}`);
  const r = spawnSync("bash", [join(work, "packages/convex/deploy.sh"), ...(o.args ?? [])], { cwd: work, env, encoding: "utf-8", timeout: 25_000 });
  return { code: r.status, stderr: r.stderr, pushed: existsSync(pushed), pushes: existsSync(`${pushed}.count`) ? readFileSync(`${pushed}.count`, "utf-8").trim().split("\n").length : 0, said: existsSync(pushed) ? readFileSync(pushed, "utf-8").trim() : null, filter: existsSync(`${pushed}.filter`) ? readFileSync(`${pushed}.filter`, "utf-8").trim() : null, checked: existsSync(checked), leased: existsSync(leased) ? readFileSync(leased, "utf-8").trim().split("\n") : null, recorded: env.CAST_PUSH_CHANGES_FILE && existsSync(env.CAST_PUSH_CHANGES_FILE) ? readFileSync(env.CAST_PUSH_CHANGES_FILE, "utf-8") : null };
}

describe("deploy.sh under a Land whose CI passed the tree (ct-116801)", () => {
  test("a clean tree at the commit the landing CI passed is pushed without a second typecheck", () => {
    expect(deploy("exit 1", { passed: "head" })).toMatchObject({ code: 0, pushed: true, checked: false });
  });

  test("another commit's pass, or uncommitted backend files on top of it, still typechecks, and a red one refuses", () => {
    expect(deploy("exit 1", { passed: "other" })).toMatchObject({ code: 1, pushed: false, checked: true });
    expect(deploy("exit 1", { passed: "head", dirty: true })).toMatchObject({ code: 1, pushed: false, checked: true });
  });
});

describe("deploy.sh and files that register no function", () => {
  test("the CLI runs with the entry filter, beside NODE_OPTIONS already set, and the switch reaches it", () => {
    expect(deploy("true").filter).toMatch(/^--require="\/.*\/packages\/convex\/scripts\/entry-filter\.cjs"\|$/);
    expect(deploy("true", { env: { NODE_OPTIONS: "--no-warnings", CONVEX_DEPLOY_ALL_FILES: "1" } }).filter).toMatch(/^--no-warnings --require="[^"]+entry-filter\.cjs"\|1$/);
  });
});

describe("deploy.sh and the files the Convex CLI generates", () => {
  const PUSH = "convex deploy -y --typecheck disable";
  test.each(["land-place-1", "merge-scratch-mj1x-ab12cd"])("a landing's own folder (%s) is pushed with codegen off, so nothing in it changes", (name) => {
    const folder = `.codecast/worktrees/${name}`;
    expect(deploy("true", { folder })).toMatchObject({ code: 0, said: `${PUSH} --codegen disable` });
    expect(deploy("true", { folder, args: ["--dry-run"] }).said).toBe(`${PUSH} --codegen disable --dry-run`);
  });

  test.each(["work", ".codecast/worktrees/change-1", ".codecast/worktrees/deploy-backend", "merge-scratch-by-hand", "land-place-1"])("anywhere else (%s) the CLI writes them as before, under a landing CI's pass too", (folder) => {
    expect(deploy("true", { folder })).toMatchObject({ code: 0, said: PUSH });
    expect(deploy("true", { folder, passed: "head" })).toMatchObject({ code: 0, said: PUSH });
  });
});

describe("deploy.sh and the deploys of other machines", () => {
  test("started by hand, it takes one turn in the repository's line and pushes under it", () => {
    const r = deploy("true", { upstream: true });
    expect(r).toMatchObject({ code: 0, pushed: true });
    expect(r.leased).toHaveLength(1);
    expect(r.leased![0]).toStartWith("repo lease --repo codecast-sh/codecast ");
    expect(r.leased![0]).toContain(" --strict --require -- ");
  });

  test("without the turn nothing is checked or pushed", () => {
    expect(deploy("true", { upstream: true, lease: "refused" })).toMatchObject({ code: 75, pushed: false, checked: false });
  });

  test.each(["/codecast.git/", "//codecast.git//", "/codecast"])("an address of the repository that ends in %s waits in its line too", (upstream) => {
    expect(deploy("true", { upstream, lease: "refused" })).toMatchObject({ code: 75, pushed: false });
  });

  test("a turn lost during the push ends the push itself, so it cannot finish beside the next holder's", () => {
    const r = deploy("true", { upstream: true, lease: "lost" });
    expect(r).toMatchObject({ code: 143, pushed: false });
    expect(r.stderr).toContain("the push was ended with it");
  });

  test("a turn whose own process was killed ends the push too, and only 1 says the turn is held", () => {
    expect(deploy("true", { upstream: true, lease: "orphaned" })).toMatchObject({ code: null, pushed: false });
    expect(deploy("true", { upstream: true, lease: "refused", env: { CAST_DEPLOY_LEASED: "0" } })).toMatchObject({ code: 75, pushed: false });
  });

  test("a deploy killed outright takes its push along too", () => {
    expect(deploy("true", { upstream: true, lease: "killed" })).toMatchObject({ code: 137, pushed: false });
  });

  test("a push something else killed is sent again under the same turn, three times in all; any other failure is not", () => {
    expect(deploy("true", { upstream: true, kills: 1 })).toMatchObject({ code: 0, pushed: true, pushes: 2 });
    expect(deploy("true", { upstream: true, kills: 2, signal: "KILL" })).toMatchObject({ code: 0, pushed: true, pushes: 3 });
    expect(deploy("true", { upstream: true, kills: 9 })).toMatchObject({ code: 143, pushed: false, pushes: 3 });
    expect(deploy("true", { upstream: true, fails: true })).toMatchObject({ code: 1, pushed: false, pushes: 1 });
  });

  test("a killed push is not sent again once main moved, the sources changed or prod got the held list; what the CLI generated is no change", () => {
    const moved = deploy("true", { kills: 1, meanwhile: "git commit -q --allow-empty -m 'landed meanwhile' && git push -q origin main" });
    expect(moved).toMatchObject({ code: 1, pushed: false, pushes: 1 });
    expect(moved.stderr).toContain("BEHIND origin/main");
    const edit = (file: string) => deploy("true", { kills: 1, meanwhile: `mkdir -p "$(dirname "$WORK/${file}")" && echo 'export {}' > "$WORK/${file}"` });
    const edited = edit("packages/convex/convex/x.ts");
    expect(edited).toMatchObject({ code: 1, pushed: false, pushes: 1 });
    expect(edited.stderr).toContain("changed since they were checked");
    expect(edit("packages/convex/convex/_generated/api.ts")).toMatchObject({ code: 0, pushed: true, pushes: 2 });
    expect(deploy("true", { tree: "lacks", prod: "lacks", kills: 1 })).toMatchObject({ code: 0, pushed: true, pushes: 2 });
    expect(deploy("true", { tree: "lacks", prod: "lacks", kills: 1, meanwhile: 'touch "$WORK/../on-prod"' })).toMatchObject({ code: 1, pushed: false, pushes: 1 });
  });

  test("a build command that holds the words --dry-run is no dry run", () => {
    expect(deploy("true", { upstream: true, lease: "refused", args: ["--cmd", "npm run build -- --dry-run"] })).toMatchObject({ code: 75, pushed: false });
  });

  test("--dry-run counts only as the first argument: after another option it may be that option's value, and is refused", () => {
    for (const args of [["--message", "--dry-run"], ["-v", "--dry-run"]]) {
      const r = deploy("true", { upstream: true, args });
      expect(r).toMatchObject({ code: 1, pushed: false, leased: null });
      expect(r.stderr).toContain("put --dry-run first");
    }
    expect(deploy("true", { upstream: true, lease: "refused", args: ["--dry-run", "-v"] })).toMatchObject({ code: 0, leased: null });
  });

  test("a landing holds the turn already, so its deploy asks for none: a second ask would wait for itself", () => {
    expect(deploy("true", { upstream: true, lease: "refused", env: { CAST_SHIP_TIP: "0".repeat(40) } })).toMatchObject({ code: 0, pushed: true, leased: null });
  });

  test("a dry run and a repository of its own ask for none", () => {
    expect(deploy("true", { upstream: true, lease: "refused", args: ["--dry-run"] })).toMatchObject({ code: 0, leased: null });
    expect(deploy("true", { lease: "refused" })).toMatchObject({ code: 0, pushed: true, leased: null });
  });

  test("DEPLOY_NO_LEASE lets a repair out while the backend that keeps the line is down, and says what it risks", () => {
    const r = deploy("true", { upstream: true, lease: "refused", env: { DEPLOY_NO_LEASE: "1" } });
    expect(r).toMatchObject({ code: 0, pushed: true, leased: null });
    expect(r.stderr).toContain("another machine may run beside this one");
    expect(deploy("true", { upstream: true, lease: "refused", env: { DEPLOY_NO_LEASE: "0" } })).toMatchObject({ code: 75, pushed: false });
  });
});

describe("which remote a deploy is judged against (scripts/convex-base-remote.sh)", () => {
  /** What the script says, plain and with --repository, in a checkout with these remotes; `partial` were cloned with a filter. */
  function asked(remotes: Record<string, string>, partial: string[] = []) {
    const dir = mkdtempSync(join(tmpdir(), "base-remote-"));
    made.push(dir);
    const { CONVEX_FRESHNESS_REMOTE: _, ...env } = process.env;
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, stdio: "pipe" });
    git("init", "-q");
    for (const [name, url] of Object.entries(remotes)) git("remote", "add", name, url);
    for (const name of partial) { git("config", `remote.${name}.promisor`, "true"); git("config", `remote.${name}.partialclonefilter`, "blob:none"); }
    mkdirSync(join(dir, "scripts"));
    cpSync(join(REPO, "scripts/convex-base-remote.sh"), join(dir, "scripts/convex-base-remote.sh"));
    return [[], ["--repository"]].map((args) => execFileSync("bash", [join(dir, "scripts/convex-base-remote.sh"), ...args], { env, encoding: "utf-8" }).trim());
  }
  const FORK = "https://github.com/someone/codecast.git";

  test.each([
    ["as cloned", "https://github.com/codecast-sh/codecast.git"], ["over ssh", "git@github.com:codecast-sh/codecast.git"],
    ["bare", "https://github.com/codecast-sh/codecast"], ["with slashes and capitals", "https://github.com/Codecast-SH/Codecast.git//"],
  ])("codecast's address %s is found beside a fork at origin, in a partial clone too", (_name, url) => {
    expect(asked({ origin: FORK, upstream: url })).toEqual(["upstream", "codecast-sh/codecast"]);
    expect(asked({ origin: FORK, upstream: url }, ["origin", "upstream"])).toEqual(["upstream", "codecast-sh/codecast"]);
  });

  test("a remote whose address cannot be read is an error, never a repository without a line", () => {
    expect(() => asked({ upstream: FORK })).toThrow();
  });

  test("a repository of its own is judged against origin and has no line", () => {
    expect(asked({ origin: FORK })).toEqual(["origin", ""]);
    expect(asked({ origin: "https://github.com/codecast-sh/codecast-mobile.git" }, ["origin"])).toEqual(["origin", ""]);
  });
});

describe("deploy.sh and a main that moves", () => {
  test("pushes when main stood still while it typechecked", () => {
    expect(deploy("true")).toMatchObject({ code: 0, pushed: true });
  });

  test("refuses when main moved while it typechecked, naming what it would have deleted", () => {
    const r = deploy("git commit -q --allow-empty -m 'landed meanwhile' && git push -q origin main");
    expect(r).toMatchObject({ code: 1, pushed: false });
    expect(r.stderr).toContain("BEHIND origin/main");
    expect(r.stderr).toContain("landed meanwhile");
  });

  test("refuses the same way in a checkout whose plain fetch leaves main out", () => {
    const r = deploy("git push -q origin main:feature && git -C ../work remote set-branches origin feature && git commit -q --allow-empty -m 'landed unseen' && git push -q origin main");
    expect(r).toMatchObject({ code: 1, pushed: false, checked: true });
    expect(r.stderr).toContain("BEHIND origin/main");
    expect(r.stderr).toContain("landed unseen");
  });
});

test("deploy.sh goes on when who is signed in to cast cannot be read: run.sh's refusal is not its own", () => {
  const started = Date.now();
  expect(deploy("true", { signInHangs: true })).toMatchObject({ code: 0, pushed: true });
  expect(Date.now() - started).toBeLessThan(15_000);
});

describe("deploy.sh and the held list of the shared folders", () => {
  test("prod has it and the tree does not: refused before the typecheck, with nothing pushed and nothing to record", () => {
    const r = deploy("true", { tree: "lacks", prod: "has" });
    expect(r).toMatchObject({ code: 1, pushed: false, checked: false, recorded: null });
    expect(r.stderr).toContain("REFUSING to push: prod holds deletions and changes of shared folders back");
    expect(r.stderr).toContain("land that one again");
    expect(r.stderr.trim().split("\n").at(-1)).toContain("Nothing was pushed");
  });

  test("a landing CI that passed the tree is no way past it", () => {
    expect(deploy("true", { tree: "lacks", prod: "has", passed: "head" })).toMatchObject({ code: 1, pushed: false, recorded: null });
  });

  test.each([["has", "has"], ["lacks", "lacks"], ["has", "lacks"]] as const)("the tree %s it and prod %s it: pushed", (tree, prod) => {
    const r = deploy("true", { tree, prod });
    expect(r).toMatchObject({ code: 0, pushed: true });
    expect(JSON.parse(r.recorded!)).toMatchObject({ adds: tree === prod ? [] : ["table:data_sync_held"], drops: [] });
  });

  test("prod cannot be read: a tree without it is refused, a tree with it is pushed as before", () => {
    const without = deploy("true", { tree: "lacks", prod: "unreadable" });
    expect(without).toMatchObject({ code: 1, pushed: false, checked: false, recorded: null });
    expect(without.stderr).toContain("prod could not be read");
    expect(without.stderr).toContain("Try again");
    const having = deploy("true", { tree: "has", prod: "unreadable" });
    expect(having).toMatchObject({ code: 0, pushed: true, recorded: "{}\n" });
    expect(having.stderr).toContain("pushing without that check");
  });

  test("a module of the tree does not load: prod itself decides, and only a prod without the list lets the push out", () => {
    const lacks = deploy("true", { tree: "lacks", prod: "lacks", moduleThrows: true });
    expect(lacks.stderr).toContain("cannot read the tree");
    expect(lacks).toMatchObject({ code: 0, pushed: true, recorded: "{}\n" });
    const has = deploy("true", { tree: "lacks", prod: "has", moduleThrows: true });
    expect(has).toMatchObject({ code: 1, pushed: false, checked: false, recorded: null });
    expect(has.stderr).toContain("REFUSING to push: prod holds deletions and changes of shared folders back");
    expect(has.stderr).not.toContain("prod could not be read");
    const unreadable = deploy("true", { tree: "lacks", prod: "unreadable", moduleThrows: true });
    expect(unreadable).toMatchObject({ code: 1, pushed: false, checked: false, recorded: null });
    expect(unreadable.stderr).toContain("prod could not be read");
  });

  test("the key from the vault reaches the question to prod after a failed diff", () => {
    expect(deploy("true", { tree: "lacks", prod: "lacks", moduleThrows: true, signInHangs: true })).toMatchObject({ code: 0, pushed: true });
  });

  test("another machine puts it on prod during the typecheck: refused", () => {
    expect(deploy("true", { tree: "lacks", prod: "gets it" })).toMatchObject({ code: 1, pushed: false, checked: true, recorded: null });
    expect(deploy("true", { tree: "has", prod: "gets it" })).toMatchObject({ code: 0, pushed: true });
  });
});
