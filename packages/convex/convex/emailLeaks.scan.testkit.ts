// The scan behind emailLeaks.guard.test.ts: every place a source file reads a
// person's address, found on the TypeScript syntax tree. A testkit (two dots in
// the name), so the Convex bundler does not deploy it.
//
// A hit is one of
//   read         `.email`, `["email"]`, `.alternate_emails`, or a stored copy named
//                like one (`.author_email`, `.owner_email`) read off anything;
//                writes (`row.email = x`) excepted
//   destructure  `const { email } = user`, `({ email }) =>`, `({ author_email }) =>`
//   spread       `{ ...user }`, `[...users]`, or a users row handed to
//                `Object.assign`, `structuredClone` or `JSON.stringify`
//   rest         `const { password, ...rest } = user`: the rest still holds the address
//   return       a public query, mutation or action handing back a users row, or a
//                list or object holding one (`return await ctx.db.get(id)`)
//   unresolved   a value that may be a users row but whose table the scan could not
//                work out (an id it cannot trace) and that is returned, spread or
//                copied, and a registration it cannot follow (a `handler:` that is
//                not a function in place or named in the file, `args:` it cannot
//                read, `.then(named)`, a query whose table it cannot find):
//                flagged, never passed
//
// What makes a value a users row is the table behind it, never the name of a
// variable: `ctx.db.get(id)` is a users row when the id is one, which is read off
// the validators (`args: { id: v.id("users") }`, `v.array(v.id("users"))`), off
// the schema (a field such as `m.user_id` is `v.id("users")` in every table that
// has it), off a type (`id: Id<"users">`, `as Id<"users">`) or off a helper's own
// return; `query("users")` names its table. Rows are followed through variables,
// destructuring, `Promise.all`, `.map`, `.filter`, `[0]`, conditionals, object and
// array literals, and into functions of the tree, called directly or by
// `ctx.runQuery(api.module.name)`.
//
// The scan reads syntax only. A full type check of this folder takes two minutes
// and 6 GB, which is no unit test.
import ts from "typescript";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ROOT, Tree, type Source, schemaFieldTables } from "./emailLeaks.tree.testkit";
import { Analysis } from "./emailLeaks.rows.testkit";
import { COPIERS, type V, isFunctionNode, literalHandler, registrationOf, returnsOf } from "./emailLeaks.names.testkit";

export { ROOT };

export type HitKind = "read" | "destructure" | "spread" | "rest" | "return" | "unresolved";
export type Hit = { unit: string; kind: HitKind; line: number; pos: number; end: number; why?: string };

// Names ending like an address that are settings or index names, not addresses.
const NOT_ADDRESSES = new Set(["hide_email", "match_people_by_email", "by_email"]);

/** A property name that holds an address: `email`, and a stored copy such as `author_email` or `alternate_emails`. */
export function isAddressName(name: string): boolean {
  return !NOT_ADDRESSES.has(name) && (name === "email" || /_emails?$/.test(name));
}


// ---------------------------------------------------------------------------------------------------------------------
// The scan


/** The handler of a public function: a call that is not `internal*` whose object argument has a `handler`, or an `httpAction` callback.
 *  `fn` is its function literal, null when it is named elsewhere (`handler: someFunction`), which is followed or reported. */
function publicHandler(call: ts.CallExpression): { node: ts.Node; fn: ts.FunctionLikeDeclaration | null } | null {
  if (!ts.isIdentifier(call.expression)) return null;
  const name = call.expression.text;
  if (/^internal/.test(name)) return null;
  const handler = registrationOf(call)?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "handler");
  if (handler) {
    const node = ts.isMethodDeclaration(handler) ? handler : ts.isPropertyAssignment(handler) ? handler.initializer : handler;
    return { node, fn: literalHandler(node) };
  }
  // `httpAction(async (ctx, req) => ...)` and `query(async (ctx) => ...)`, a registration with no `handler` key.
  if (["httpAction", "query", "mutation", "action"].includes(name) && call.arguments[0] && literalHandler(call.arguments[0])) return { node: call.arguments[0], fn: literalHandler(call.arguments[0]) };
  return null;
}

function unitName(stmt: ts.Statement): string {
  if (ts.isFunctionDeclaration(stmt)) return stmt.name?.text ?? "(top level)";
  if (ts.isVariableStatement(stmt)) {
    const d = stmt.declarationList.declarations[0];
    return d && ts.isIdentifier(d.name) ? d.name.text : "(top level)";
  }
  return "(top level)";
}

/** `Object.assign`, `JSON.stringify`: the dotted name of a call's callee, when it is one. */
function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) return `${e.expression.text}.${e.name.text}`;
  return "";
}

function hitsOf(tree: Tree, fields: Map<string, Set<string>>, src: Source): Hit[] {
  const sf = src.sf;
  const hits: Hit[] = [];
  for (const stmt of sf.statements) {
    const unit = unitName(stmt);
    const add = (kind: HitKind, node: ts.Node, why?: string) => hits.push({ unit, kind, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, pos: node.getStart(sf), end: node.getEnd(), ...(why ? { why } : {}) });
    const flag = (kind: HitKind, node: ts.Node, v: V) => {
      if (v === "R" || v === "H") add(kind, node);
      else if (v === "U") add("unresolved", node);
    };
    let analysis: Analysis | null = null;
    const facts = () => (analysis ??= new Analysis(tree, src, fields, 0, stmt));
    const walk = (n: ts.Node, writeTarget = false) => {
      if (ts.isPropertyAccessExpression(n) && isAddressName(n.name.text) && !writeTarget) add("read", n);
      else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && isAddressName(n.argumentExpression.text) && !writeTarget) add("read", n);
      else if (ts.isObjectBindingPattern(n)) {
        for (const el of n.elements) {
          if (el.dotDotDotToken) {
            const decl = n.parent;
            if (ts.isVariableDeclaration(decl) && decl.initializer) flag("rest", el, facts().verdict(decl.initializer));
          } else if (isAddressName(((el.propertyName ?? el.name) as ts.Identifier).text ?? "")) add("destructure", el);
        }
      } else if (ts.isObjectLiteralExpression(n) && ts.isBinaryExpression(n.parent) && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && n.parent.left === n) {
        // `({ email } = user)`: a destructuring assignment is an object literal on the left of `=`.
        for (const p of n.properties) {
          if ((ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) && ts.isIdentifier(p.name) && isAddressName(p.name.text)) add("destructure", p);
        }
      } else if (ts.isSpreadAssignment(n) || ts.isSpreadElement(n)) {
        if (!(ts.isSpreadElement(n) && ts.isCallExpression(n.parent) && COPIERS.has(calleeName(n.parent)))) flag("spread", n, facts().verdict(n.expression));
      } else if (ts.isNewExpression(n)) {
        if (facts().rowIntoUnknownCall(n)) add("unresolved", n, facts().rowIntoUnknownCall(n)!);
      } else if (ts.isCallExpression(n)) {
        if (!COPIERS.has(calleeName(n)) && facts().rowIntoUnknownCall(n)) add("unresolved", n, facts().rowIntoUnknownCall(n)!);
        if (COPIERS.has(calleeName(n))) for (const arg of n.arguments) flag("spread", arg, facts().verdict(arg));
        const handler = publicHandler(n);
        if (handler?.fn) for (const r of returnsOf(handler.fn)) flag("return", r, facts().verdict(r));
        else if (handler) {
          // `handler: someFunction`: followed when the function is in the tree, else unresolved. Never passed.
          const named = ts.isIdentifier(handler.node) ? facts().functionNamed(handler.node.text) : null;
          if (named && isFunctionNode(named.node as ts.Node)) flag("return", handler.node, facts().verdictOfFunction(named.node, named.src, n));
          else add("unresolved", handler.node);
        }
      }
      // A write's target is not a read: `row.email = x`.
      const isAssign = ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken;
      ts.forEachChild(n, (c) => walk(c, isAssign && (n as ts.BinaryExpression).left === c));
    };
    ts.forEachChild(stmt, (c) => walk(c));
    // The statement itself can be a read (a bare expression statement).
    if (ts.isExpressionStatement(stmt)) walk(stmt.expression);
  }
  return hits;
}

export type ScanResult = {
  /** `file:unit` -> hit count, for every source file. */
  found: Map<string, number>;
  /** `file:unit` -> where each hit is and of what kind, to say what a listed function does. */
  detail: Map<string, Hit[]>;
  /** Every hit of one probe module, by the name it was given. */
  probes: Map<string, Hit[]>;
};

const probePath = (name: string) => join(ROOT, `${name}.probe.ts`);

function sourcePaths(): string[] {
  const out: string[] = [];
  (function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      if (name === "_generated" || name === "node_modules") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !/\.test\.ts$|\.testkit\.ts$/.test(name)) out.push(path);
    }
  })(ROOT);
  // The helper reads the address on purpose: it is what every other file goes through.
  return out.filter((p) => relative(ROOT, p) !== "lib/personNaming.ts");
}

const SHARED = join(ROOT, "../../shared");

/** The helpers in packages/shared that take a users row (the handle, the git identity, the owner and goal matchers). Their keys read `shared/<path>`. */
function sharedPaths(): string[] {
  const out: string[] = [];
  (function walk(dir: string) {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name === "ratchet" || name.startsWith(".")) continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith(".ts") && !/\.test\.ts$|\.testkit\.ts$|\.d\.ts$/.test(name)) out.push(path);
    }
  })(SHARED);
  return out;
}

/** The name a file goes by in the list: relative to this folder, and `shared/<path>` for a helper in packages/shared. */
const fileKey = (path: string): string => (path.startsWith(SHARED) ? `shared/${relative(SHARED, path)}` : relative(ROOT, path));

/** Scans the tree, and the probe modules (which exist only in memory and sit beside the real files). */
export function scan(probes: Record<string, string> = {}): ScanResult {
  const virtual = new Map(Object.entries(probes).map(([name, text]) => [probePath(name), text]));
  const tree = new Tree(virtual);
  const fields = schemaFieldTables(tree);
  const found = new Map<string, number>();
  const detail = new Map<string, Hit[]>();
  for (const path of [...sourcePaths(), ...sharedPaths()]) {
    const src = tree.load(path);
    if (!src) continue;
    const file = fileKey(path);
    for (const h of hitsOf(tree, fields, src)) {
      const key = `${file}:${h.unit}`;
      found.set(key, (found.get(key) ?? 0) + 1);
      (detail.get(key) ?? detail.set(key, []).get(key)!).push(h);
    }
  }
  const probeHits = new Map<string, Hit[]>();
  for (const [path] of virtual) {
    const src = tree.load(path);
    if (src) probeHits.set(relative(ROOT, path).replace(/\.probe\.ts$/, ""), hitsOf(tree, fields, src));
  }
  return { found, detail, probes: probeHits };
}
