// The header both push paths send with a push (push-header.cjs), seen by a server on this machine that stands in for
// production: the real deploy.sh and the watcher's real push() run the real Convex CLI in a throwaway checkout, with an
// invented key and an environment of their own, so nothing here can reach production.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

setDefaultTimeout(120_000);

const REPO = realpathSync(join(import.meta.dir, "../../.."));
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

const START = "/api/deploy2/start_push";
const FINISH = "/api/deploy2/finish_push";

/** What the backend answers a push of one module with; every request is kept. With `refuses`, a push without the header is turned away. */
function standIn(refuses: boolean) {
  const asked: { path: string; header: string | null }[] = [];
  const schemaChange = { allocatedComponentIds: {}, schemaIds: {} };
  const app = { definitionPath: "", componentPath: "", args: {}, childComponents: {}, httpRoutes: { httpModuleRoutes: null, mounts: [] }, exports: {} };
  const root = {
    definition: { path: "", definitionType: { type: "app" }, childComponents: [], httpMounts: {}, exports: { type: "branch", branch: [] } },
    schema: null, functions: {}, udfConfig: { serverVersion: "1.36.1", importPhaseRngSeed: null, importPhaseUnixTimestamp: null },
  };
  const answers: Record<string, unknown> = {
    "/api/get_config_hashes": { config: { functions: "convex/" }, moduleHashes: [], nodeDependencies: [], udfServerVersion: "1.36.1" },
    "/api/v1/get_canonical_urls": { convexCloudUrl: "http://127.0.0.1:9", convexSiteUrl: "http://127.0.0.1:9" },
    "/api/deploy2/evaluate_push": { schemaChange },
    [START]: { environmentVariables: {}, externalDepsId: null, componentDefinitionPackages: {}, appAuth: [], analysis: { "": root }, app, schemaChange },
    "/api/deploy2/wait_for_schema": { type: "complete" },
    [FINISH]: { authDiff: { added: [], removed: [] }, definitionDiffs: {}, componentDiffs: {} },
  };
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => {
    const path = new URL(req.url).pathname;
    const header = req.headers.get("x-codecast-push");
    asked.push({ path, header });
    await req.arrayBuffer();
    if (refuses && [START, FINISH].includes(path) && header === null) return Response.json({ code: "OldPush", message: "this push comes from an old tool" }, { status: 403 });
    return Response.json(answers[path] ?? {});
  } });
  return { server, asked };
}

/** A push in a checkout of its own: by `deploy.sh`, by the watcher, or by the bare CLI. `preload` replaces push-header.cjs, or takes it away. */
async function push(by: "deploy.sh" | "watcher" | "bare", { refuses = false, preload }: { refuses?: boolean; preload?: string | null } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "push-header-")));
  made.push(dir);
  const [work, bin] = [join(dir, "work"), join(dir, "bin")];
  const pkg = join(work, "packages/convex");
  const write = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };
  const shim = (name: string, body: string) => { write(join(bin, name), `#!/bin/bash\n${body}\n`); chmodSync(join(bin, name), 0o755); };
  for (const file of ["packages/convex/deploy.sh", "scripts/convex-base-remote.sh", "scripts/convex-prod-env.sh", ...["entry-filter.cjs", "push-header.cjs", "gated-push.ts", "held-list.ts", "prod-diff.ts", "typecheck.ts"].map((f) => `packages/convex/scripts/${f}`)]) {
    mkdirSync(dirname(join(work, file)), { recursive: true });
    cpSync(join(REPO, file), join(work, file));
  }
  const header = join(pkg, "scripts/push-header.cjs");
  if (preload === null) rmSync(header);
  else if (preload !== undefined) writeFileSync(header, preload);
  write(join(work, "patches/convex-auth-iss-fix.sh"), "exit 0\n");
  write(join(work, ".gitignore"), "node_modules\n.env.local\n_generated\n");
  write(join(pkg, "package.json"), JSON.stringify({ name: "stand-in", dependencies: { convex: "*" } }));
  write(join(pkg, "convex/hello.ts"), `import { queryGeneric } from "convex/server";\nexport const hello = queryGeneric({ args: {}, handler: async () => "hi" });\n`);
  symlinkSync(join(REPO, "packages/convex/node_modules"), join(pkg, "node_modules"));

  const { server, asked } = standIn(refuses);
  const url = `http://127.0.0.1:${server.port}`;
  const env: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: dir, TMPDIR: dir, CI: "1", GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
    DEPLOY_NO_INTERACTIVE: "1", CONVEX_FRESHNESS_REMOTE: "origin", CAST_SHIP: "1",
    CONVEX_SELF_HOSTED_URL: url, CONVEX_SELF_HOSTED_ADMIN_KEY: "stand-in", CONVEX_VERSION_API_ORIGIN: url,
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: "pipe" });
  git(dir, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", join(dir, "origin.git"));
  git(work, "add", "-A");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  const cli = join(REPO, "packages/convex/node_modules/convex/bin/main.js");
  shim("cast", "exit 0"); // no vault, no deploy recorded
  shim("bun", "exit 0"); // the checks before the push have tests of their own
  shim("npx", `[ "$1" = convex ] || exit 1\nshift\nexec node '${cli}' "$@"`);
  const command = {
    "deploy.sh": ["bash", join(pkg, "deploy.sh")],
    watcher: [process.execPath, "-e", `process.exit(await (await import(${JSON.stringify(join(pkg, "scripts/gated-push.ts"))})).push())`],
    bare: ["node", cli, "deploy", "-y", "--typecheck", "disable"],
  }[by];
  const child = Bun.spawn(command, { cwd: pkg, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  server.stop(true);
  return { code, said: out + err, asked, pushes: asked.filter((a) => a.path === START || a.path === FINISH).map((a) => [a.path, a.header]) };
}

test.each(["deploy.sh", "watcher"] as const)("a push by %s carries the header on both requests that push, and on no other", async (by) => {
  const r = await push(by);
  expect([r.code, r.pushes]).toEqual([0, [[START, "1"], [FINISH, "1"]]]);
  const others = r.asked.filter((a) => a.path !== START && a.path !== FINISH);
  expect(others.length).toBeGreaterThan(0);
  expect(others.every((a) => a.header === null)).toBe(true);
  expect((await push(by, { refuses: true })).code).toBe(0);
});

test("the bare Convex CLI sends none, and is refused where the header is asked for", async () => {
  const open = await push("bare");
  expect([open.code, open.pushes]).toEqual([0, [[START, null], [FINISH, null]]]);
  const refused = await push("bare", { refuses: true });
  expect(refused.code).not.toBe(0);
  expect(refused.pushes).toEqual([[START, null]]);
});

test.each(["deploy.sh", "watcher"] as const)("%s stops before it pushes, and says why, when the header's file is gone, breaks or does nothing", async (by) => {
  for (const preload of [null, "throw new Error('broken');\n", ""]) {
    const r = await push(by, { preload });
    expect(r.code).not.toBe(0);
    expect(r.asked).toEqual([]);
    expect(r.said).toMatch(/REFUSING to (deploy|push): packages\/convex\/scripts\/push-header\.cjs, .* did not load into node\. Nothing was pushed\./);
  }
});
