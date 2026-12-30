// Loaded into the Convex CLI (NODE_OPTIONS --require) by both push paths, deploy.sh and gated-push.ts.
//
// The CLI deploys every file under convex/ as a module of its own, helpers that define no function included, and the
// backend looks up every deployed module at the start of each action and HTTP action. On 2026-12-30 those lookups held
// production at its ceiling (ct-114283), and more than half of the modules were helpers and the chunks they force.
// So the files that register nothing (helper-modules.ts loads each one to see) are taken out of the entry points the
// CLI hands to esbuild. Their code still ships inside whatever imports it. No file moves, and codegen, which lists
// files by itself, writes what it always did.
//
// A file that cannot be told stays in. When the list cannot be made at all, the push goes ahead with every file and says
// so. CONVEX_DEPLOY_ALL_FILES=1 packages/convex/deploy.sh deploys every file on purpose, until the next push.
const { spawnSync } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { join, relative, sep } = require("node:path");

const PKG = realpathSync(join(__dirname, ".."));
const FUNCTIONS = join(PKG, "convex");
const LIST_TIMEOUT_MS = 180_000;

let helpers;
function helperFiles() {
  if (helpers) return helpers;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.CONVEX_SELF_HOSTED_ADMIN_KEY;
  const r = spawnSync("bun", [join(__dirname, "helper-modules.ts")], { cwd: PKG, env, encoding: "utf8", timeout: LIST_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  try {
    if (r.status !== 0) throw new Error((r.stderr || r.error?.message || `exit ${r.status}`).trim().split("\n").slice(-5).join("\n"));
    helpers = new Set(JSON.parse(r.stdout));
    for (const line of r.stderr.split("\n")) if (line.startsWith("helper-modules: ")) console.error(line);
  } catch (e) {
    console.error(`warning: could not tell which files register no function, so every file is deployed: ${e.message}`);
    helpers = new Set();
  }
  return helpers;
}

function withoutHelpers(options) {
  const { entryPoints, outbase } = options ?? {};
  // The schema and the auth config are built alone; only the functions build has a list worth cutting.
  if (!Array.isArray(entryPoints) || entryPoints.length < 2 || !outbase || realpathSync(outbase) !== FUNCTIONS) return options;
  const skip = helperFiles();
  const kept = entryPoints.filter((file) => !skip.has(relative(outbase, file).split(sep).join("/")));
  console.error(`deploying ${kept.length} of ${entryPoints.length} files as modules; ${entryPoints.length - kept.length} register no function and ship inside what imports them`);
  return { ...options, entryPoints: kept };
}

// The CLI requires esbuild from its own package. Its exports are read-only getters, so the cached module's exports are
// replaced by a copy whose build() cuts the list first.
if (process.env.CONVEX_DEPLOY_ALL_FILES !== "1") {
  try {
    const file = require.resolve("esbuild", { paths: [realpathSync(join(PKG, "node_modules", "convex"))] });
    const esbuild = require(file);
    require.cache[file].exports = { ...esbuild, build: (options) => esbuild.build(withoutHelpers(options)) };
  } catch (e) {
    console.error(`warning: the filter for files that register no function did not load, so every file is deployed: ${e.message}`);
  }
}
