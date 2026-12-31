import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { registersFunction } from "./helper-modules";

// Bundles and loads the whole backend, which a busy machine takes a while for.
setDefaultTimeout(240_000);

const PKG = realpathSync(join(import.meta.dir, ".."));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "entry-filter-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Module = { path: string; source: string };

async function output(cmd: string[], cwd: string, env: Record<string, string | undefined> = process.env) {
  const child = Bun.spawn(cmd, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} exited ${code}:\n${stderr.slice(-3000)}`);
  return { stdout, stderr };
}

test("a file counts as a helper only when no export is a function Convex registers", () => {
  expect(registersFunction({ a: 1, b: null, c: () => 1, d: { isRouter: true } })).toBe(false);
  for (const kind of ["isQuery", "isMutation", "isAction", "isHttp", "isRegistered"]) {
    expect(registersFunction({ helper: () => 1, f: Object.assign(() => 1, { [kind]: true }) })).toBe(true);
  }
});

// The real CLI builds the push it would send. It runs in an empty project that only points at our functions, with a
// made-up key and a stand-in server, so it reads no .env.local and reaches nothing.
test("a filtered push registers exactly what the source tree does, with fewer modules", async () => {
  using server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ config: { functions: "convex/" }, moduleHashes: [], nodeDependencies: [], udfServerVersion: "1.0.0" }) });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "stand-in", dependencies: { convex: "*" } }));
  writeFileSync(join(dir, "convex.json"), JSON.stringify({ functions: relative(dir, join(PKG, "convex")) }));
  const { CONVEX_DEPLOYMENT: _d, CONVEX_DEPLOY_ALL_FILES: _a, ...env } = process.env;
  const { stderr } = await output(["node", join(PKG, "node_modules/convex/bin/main.js"), "deploy", "-y", "--typecheck", "disable", "--codegen", "disable",
    "--url", `http://127.0.0.1:${server.port}`, "--admin-key", "stand-in", "--write-push-request", join(dir, "push")], dir,
    { ...env, NODE_OPTIONS: `--require="${join(PKG, "scripts/entry-filter.cjs")}"` });
  expect(stderr).toMatch(/deploying \d+ of \d+ files as modules/);
  expect(stderr).not.toContain("warning:");
  expect(stderr).not.toContain("did not load");

  const { schema, changedModules } = JSON.parse(readFileSync(join(dir, "push.json"), "utf8")).appDefinition as { schema: Module | null; changedModules: Module[] };
  const paths = changedModules.map((m) => m.path);
  expect(schema).not.toBeNull();
  expect(paths).toEqual(expect.arrayContaining(["http.js", "crons.js", "auth.config.js"]));
  const helper = "lib/access.js";
  expect(paths).not.toContain(helper);

  const out = join(dir, "out");
  for (const m of changedModules) {
    mkdirSync(dirname(join(out, m.path)), { recursive: true });
    writeFileSync(join(out, m.path), m.source);
  }
  writeFileSync(join(out, "package.json"), '{"type":"module"}');
  // In processes of their own, so this one never holds the backend twice.
  const read = `
    console.log = console.info = console.debug = console.warn = console.error;
    const { namesFromModule, moduleName } = await import(${JSON.stringify(join(import.meta.dir, "prod-diff.ts"))});
    const names = [];
    for (const p of ${JSON.stringify(paths.filter((p) => !p.startsWith("_deps/")))}) names.push(...namesFromModule(moduleName(p), await import(${JSON.stringify(out)} + "/" + p)));
    await Bun.write(Bun.stdout, JSON.stringify(names)); process.exit(0);`;
  const [pushed, tree] = await Promise.all([output([process.execPath, "-e", read], PKG), output([process.execPath, join(import.meta.dir, "prod-diff.ts"), "--tree-only"], PKG)]);
  const functions = (json: string) => (JSON.parse(json) as string[]).filter((n) => /^(fn|http):/.test(n)).sort();
  expect(functions(pushed.stdout).length).toBeGreaterThan(1000);
  expect(functions(pushed.stdout)).toEqual(functions(tree.stdout));
});
