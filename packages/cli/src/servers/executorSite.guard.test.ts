// No module the command executor can reach derives a site address from a Convex
// URL without the config's own `site_url` first.
//
// An extra server's lane config carries an explicit `site_url`: its HTTP
// address is not always `<name>.convex.cloud` with the tail swapped, so
// `convex_url.replace(".cloud", ".site")` is only right for the default's own
// config. A lane path that derives it sends the lane's token to a guessed
// host. The executor's own lines are pinned in daemonWiring.test.ts; this walks
// every module they hand a config to, so a new line in a leaf a lane reaches
// (the way stableContext.ts takes one) fails here as soon as it is written.
//
// What counts as reachable: the static import graph of daemon.ts, which defines
// executeRemoteCommand, plus the targets of daemon.ts's own `import("...")`
// calls and everything those import statically (boot.js, planAutoDispatch.js and
// the rest the daemon loads lazily). bootGraph.ts CAN follow `import()` and
// `require()` calls everywhere (`calls: true`), but from daemon.ts that is ~1600
// modules: the command groups (commandGroups.ts) pull the whole CLI in, and
// those modules run in a `cast` child the daemon spawns, which choose.ts keeps
// off any server whose site is not the derived one. They are not scanned, so a
// derivation added only behind a dynamic import deeper than daemon.ts's own is
// not caught here.
//
// daemon.ts itself is not scanned whole: it derives the default's site in a
// dozen places that no lane config reaches. Only the bodies of the two executor
// functions are, with the same rule (daemonWiring.test.ts pins their `site_url ??`
// too, but only for the double-quoted form).

import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { buildBootGraph, callImportSpecifiers, importChain, repoRootFrom, resolveSpecifier } from "../bench/bootGraph.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = repoRootFrom(SRC);
const DAEMON = path.join(SRC, "daemon.ts");
const EXECUTOR_FUNCTIONS = ["async function executeCommandBatch(", "async function executeRemoteCommand("];
const rel = (file: string) => path.relative(SRC, file);

// `.replace(".cloud"`, with ' or ` quotes, `.replaceAll`, or a regex `/\.cloud`.
const DERIVATION = /\.replace(?:All)?\(\s*(?:(["'`])\.cloud\1|\/\\\.cloud)/g;

/**
 * Derivations in `source` whose own expression does not start from `site_url ??`.
 * Guarded means: the nearest `site_url ??` before the call, within the same statement, with only
 * a property path (names, dots, `?`, `!`, parens) between them, as in
 * `config.site_url ?? config.convex_url?.replace(".cloud", ".site")`.
 */
export function unguardedDerivations(source: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  for (const m of source.matchAll(DERIVATION)) {
    const at = m.index!;
    const lineStart = source.lastIndexOf("\n", at) + 1;
    const line = source.slice(lineStart, source.indexOf("\n", at) === -1 ? undefined : source.indexOf("\n", at));
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    const statementStart = source.lastIndexOf(";", at) + 1;
    const head = source.slice(statementStart, at);
    const guard = head.lastIndexOf("site_url");
    const between = guard === -1 ? null : /^site_url\s*\?\?([\s\S]*)$/.exec(head.slice(guard))?.[1];
    if (between !== null && between !== undefined && /^[\s\w$.?!]*$/.test(between)) continue;
    out.push({ line: source.slice(0, at).split("\n").length, text: line.trim() });
  }
  return out;
}

/**
 * Every unguarded derivation that is allowed to stay, by file: how many, and why no lane config reaches it.
 * An entry is exact, so a second derivation in an allowed file fails, and so does an entry its file no longer needs.
 */
const ALLOWED: Record<string, { count: number; why: string }> = {
  "blame.ts": {
    count: 1,
    why: "reached from the editor's local HTTP code server, whose blameAuth is the daemon's activeConfig (set once in main() from the default config) or readConfig(): no command, no lane",
  },
  "herdMirror.ts": {
    count: 1,
    why: "serverTitles(readConfig()) in the daemon's herd sync: the machine's own default config, read from disk, never a lane's",
  },
  "hosts/providers/codecast.ts": {
    count: 1,
    why: "codecastMachine reads readAuthConfig(defaultConfigDir()) itself: it takes no config from a caller (deps.config is how tests inject one)",
  },
  "planAutoDispatch.ts": {
    count: 1,
    why: "started once from main() with the daemon's own startup config, polling the default server's plans",
  },
  "secrets/signinBrowser.ts": {
    count: 1,
    why: "cliEndpoint reads the default config.json from defaultConfigDir() and pairs its own token with its own derived site, never a lane's token with a guess",
  },
  "servers/boot.ts": {
    count: 1,
    why: "admitCommands returns at once for a lane config (isLaneConfig); the line only answers a refused command of the default server",
  },
  "servers/choose.ts": {
    count: 1,
    why: "pick() derives the site only to compare it with the server's stored site and refuse a mismatch: nothing is sent to it",
  },
};

describe("the site derivation rule", () => {
  test("a derivation that starts from the config's own site_url is guarded, in any quote style", () => {
    expect(unguardedDerivations('const siteUrl = config.site_url ?? config.convex_url.replace(".cloud", ".site");')).toEqual([]);
    expect(unguardedDerivations("const siteUrl = config.site_url ?? config.convex_url?.replace('.cloud', '.site');")).toEqual([]);
    expect(unguardedDerivations("const s = c.site_url ??\n    c.convex_url!.replace(`.cloud`, `.site`);")).toEqual([]);
  });

  test("a derivation with no site_url before it is not, whichever way it is written", () => {
    for (const code of [
      'const s = config.convex_url.replace(".cloud", ".site");',
      "const s = config.convex_url.replace('.cloud', '.site');",
      "const s = config.convex_url.replace(`.cloud`, `.site`);",
      'const s = config.convex_url.replaceAll(".cloud", ".site");',
      "const s = new URL(u).hostname.replace(/\\.cloud$/, '.site');",
      'const s = (o.config.convex_url || "").replace(".cloud", ".site");',
    ]) expect(unguardedDerivations(code), code).toHaveLength(1);
  });

  test("site_url elsewhere does not guard it: an earlier statement, another property, or a name that merely contains it", () => {
    expect(unguardedDerivations('const a = config.site_url ?? "x";\nconst s = config.convex_url.replace(".cloud", ".site");')).toHaveLength(1);
    expect(unguardedDerivations('const o = { a: config.site_url ?? 1, b: config.convex_url.replace(".cloud", ".site") };')).toHaveLength(1);
    expect(unguardedDerivations('const s = config.site_url_old ?? config.convex_url.replace(".cloud", ".site");')).toHaveLength(1);
    expect(unguardedDerivations('const s = pick(config.site_url ?? x).convex_url.replace(".cloud", ".site");')).toHaveLength(1);
  });

  test("a comment that names the call is not a derivation", () => {
    expect(unguardedDerivations('// the derived one is .replace(".cloud", ".site")\n/** x.replace(".cloud", ".site") */\n * y.replace(".cloud", ".site")')).toEqual([]);
  });
});

describe("what the command executor can reach", () => {
  const daemonSource = fs.readFileSync(DAEMON, "utf8");

  // daemon.ts's own import("...") targets, with everything each imports statically.
  const lazyTargets = callImportSpecifiers(daemonSource)
    .map((spec) => resolveSpecifier(spec, DAEMON, ROOT))
    .filter((file): file is string => file !== null);
  const GRAPH_WALK_TIMEOUT = 60_000;
  const graph = buildBootGraph([DAEMON, ...lazyTargets], ROOT);
  const scanned = [...graph.nodes.keys()].filter((file) => fs.existsSync(file) && file !== DAEMON).sort();

  test("the walk reaches the modules a lane config is handed to, statically and through the daemon's own import() calls", () => {
    const reached = new Set(scanned.map(rel));
    for (const file of ["stableContext.ts", "herdMirror.ts", "servers/boot.ts", "servers/lanes.ts", "planAutoDispatch.ts"]) expect(reached.has(file), file).toBe(true);
    expect(lazyTargets.length).toBeGreaterThan(10);
  }, GRAPH_WALK_TIMEOUT);

  test("every derivation in them starts from the config's own site_url, or is one a lane config never reaches", () => {
    const found = new Map<string, { line: number; text: string }[]>();
    for (const file of scanned) {
      const hits = unguardedDerivations(fs.readFileSync(file, "utf8"));
      if (hits.length) found.set(rel(file), hits);
    }
    const problems: string[] = [];
    for (const [file, hits] of found) {
      const allowed = ALLOWED[file];
      if (allowed && hits.length === allowed.count) continue;
      const chain = importChain(graph, path.join(SRC, file))?.slice(1).map(rel).join(" > ");
      problems.push(`${file}: ${allowed ? `${hits.length} derivations, ${allowed.count} allowed` : "not allowed"}\n${hits.map((h) => `    ${file}:${h.line}  ${h.text}`).join("\n")}\n    reached by (daemon.ts or one of its import() targets) > ${chain}`);
    }
    for (const file of Object.keys(ALLOWED)) if (!found.has(file)) problems.push(`${file}: allowed in ALLOWED but has no unguarded derivation any more, or is no longer reachable: remove the entry`);
    expect(
      problems,
      `A lane's config carries an explicit site_url, and a site derived from convex_url can be a different host, so a token sent to it goes to the wrong place.\nStart from the config's own: \`config.site_url ?? config.convex_url.replace(".cloud", ".site")\`.\nOnly when no lane config reaches the line, add it to ALLOWED with the reason.\n`,
    ).toEqual([]);
  }, GRAPH_WALK_TIMEOUT);

  test("every allowed entry says why", () => {
    for (const [file, { why }] of Object.entries(ALLOWED)) {
      expect(fs.existsSync(path.join(SRC, file)), file).toBe(true);
      expect(why.length, file).toBeGreaterThan(20);
    }
  });

  test("the two executor functions in daemon.ts derive nothing but from config.site_url", () => {
    for (const name of EXECUTOR_FUNCTIONS) {
      const start = daemonSource.indexOf(name);
      expect(start, name).toBeGreaterThan(-1);
      const body = daemonSource.slice(start, daemonSource.indexOf("\n}\n", start));
      expect(unguardedDerivations(body), name).toEqual([]);
    }
  });
});
