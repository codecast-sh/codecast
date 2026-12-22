// Runs functions of daemon.ts that no test can reach without booting the daemon: they are cut from its source and
// bound to what daemon.ts itself imports, to the module state they share, and to the stand-ins a test passes.
import { readFileSync } from "node:fs";
import { functionBlock } from "./sourceRegion.js";

const srcDir = new URL("../", import.meta.url);
const source = readFileSync(new URL("daemon.ts", srcDir), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });

// biome-ignore lint/suspicious/noExplicitAny: whatever the daemon's own functions are.
type Scope = Record<string, any>;

/** daemon.ts's own imports by local name, each module loaded for the names `text` uses. */
async function importsUsed(text: string): Promise<Scope> {
  const scope: Scope = {};
  for (const [, clause, from] of source.matchAll(/^import (?!type )([^;"]+?) from "([^"]+)";/gm)) {
    const names = clause.startsWith("{")
      ? clause.slice(1, -1).split(",").map((n) => n.replace(/\/\/.*$/gm, "").trim()).filter((n) => n && !n.startsWith("type ")).map((n) => n.split(/\s+as\s+/))
      : [[clause.startsWith("*") ? "*" : "default", clause.replace(/^\*\s+as\s+/, "").trim()]];
    const used = names.filter(([name, local = name]) => new RegExp(`\\b${local.replace("$", "\\$")}\\b`).test(text));
    if (used.length === 0) continue;
    const mod = await import(from.startsWith(".") ? new URL(from, srcDir).href : from);
    for (const [name, local = name] of used) scope[local] = name === "*" ? mod : mod[name];
  }
  return scope;
}

/** A function of daemon.ts, or a constant it declares on one line. */
function cutOut(name: string): string {
  return new RegExp(`^const ${name} = .*;$`, "m").exec(source)?.[0] ?? functionBlock(source, name).text;
}

/** The functions `names` of daemon.ts, with `stubs` over everything else they reach. A name that is neither theirs,
 *  imported nor stubbed throws a ReferenceError naming it. */
export async function cutDaemon(names: string[], stubs: Scope): Promise<Scope> {
  const text = names.map(cutOut).join("\n");
  const scope: Scope = { ...(await importsUsed(text)), ...stubs };
  scope.load = (from: string) => import(new URL(from, srcDir).href);
  const js = transpiler.transformSync(text).replace(/^export /gm, "").replaceAll("import(", "load(");
  const bound = new Function("scope", `with (scope) { ${js}\nreturn { ${names.join(", ")} }; }`)(scope) as Scope;
  // One function calls the next through the scope, so a test's stand-in for it wins.
  for (const name of names) scope[name] ??= bound[name];
  return scope;
}
