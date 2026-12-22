// The scan behind emailLeaks.guard.test.ts: every place a source file reads a
// person's address, found on the TypeScript syntax tree rather than with
// patterns, so it does not matter what the receiver is called. A testkit (two
// dots in the name), so the Convex bundler does not deploy it.
//
// A hit is one of
//   read         `.email` or `["email"]` read off anything (and `alternate_emails`),
//                writes (`row.email = x`) excepted
//   destructure  `const { email } = user`, `({ email }) =>`
//   spread       `{ ...user }` of a users row
//   return       a public query, mutation or action handing back a whole users
//                row (`return await ctx.db.get(userId)`), or one inside what it returns
// A users row is recognised by its variable name (the receiver list below) or by
// how it was got: `ctx.db.get(...)` with a person-like id, `query("users")`.
import ts from "typescript";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export const ROOT = import.meta.dir;

export type HitKind = "read" | "destructure" | "spread" | "return";
export type Hit = { unit: string; kind: HitKind; line: number };

const ADDRESS_FIELDS = new Set(["email", "alternate_emails"]);
// A variable that holds a users row, or a list of them, by its name alone. Narrow on purpose: a row whose
// variable is named otherwise is caught when it was got as one (personVars) or when its address is read.
const PERSON_VAR = /^(?:u|user|users|\w*User|\w*Users)$/;
// An id or a map that names a person: what `ctx.db.get(...)` is handed to get a users row.
const PERSON_REF = /user|owner|author|assignee|actor|creator|inviter|sender|member|poster|person|contributor|teammate|roster|who\b/i;
// Wrappers that make a function callable from a client.
const PUBLIC_WRAPPERS = new Set(["query", "mutation", "action", "cliWrite"]);

const unwrap = (e: ts.Expression): ts.Expression => {
  while (
    ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) ||
    ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)
  ) e = e.expression;
  return e;
};

/** Whether a call chain starts at `query("users")`. */
function queriesUsers(e: ts.Expression): boolean {
  e = unwrap(e);
  if (ts.isCallExpression(e)) {
    const callee = e.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "query") {
      const a = e.arguments[0];
      if (a && ts.isStringLiteralLike(a) && a.text === "users") return true;
    }
    return queriesUsers(callee);
  }
  return ts.isPropertyAccessExpression(e) ? queriesUsers(e.expression) : false;
}

/** Whether an expression is a users row (or a list of them), on its face. */
function isPersonRow(e: ts.Expression, vars: Set<string>, sf: ts.SourceFile): boolean {
  e = unwrap(e);
  if (ts.isIdentifier(e)) return vars.has(e.text) || PERSON_VAR.test(e.text);
  if (ts.isPropertyAccessExpression(e)) return e.name.text === "user";
  if (ts.isCallExpression(e)) {
    if (queriesUsers(e)) return true;
    const callee = e.expression;
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "get" && e.arguments.length === 1) {
      const recv = callee.expression.getText(sf);
      // `ctx.db.get(id)` is a users row when the id names a person; `byId.get(id)` when the map does.
      return /\bdb$/.test(recv) ? PERSON_REF.test(e.arguments[0].getText(sf)) : PERSON_REF.test(recv);
    }
  }
  return false;
}

/** The variables of a unit that were got as users rows. */
function personVars(unit: ts.Node, sf: ts.SourceFile): Set<string> {
  const vars = new Set<string>();
  const walk = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isPersonRow(n.initializer, vars, sf)) vars.add(n.name.text);
    ts.forEachChild(n, walk);
  };
  walk(unit);
  return vars;
}

/** The expressions a function hands back, not looking into functions nested in it. */
function returnedBy(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isFunctionLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, walk);
  };
  ts.forEachChild(fn.body, walk);
  return out;
}

/** The users rows inside one returned expression: itself, a branch of it, or a value in an object or array it builds. */
function rowsIn(e: ts.Expression, vars: Set<string>, sf: ts.SourceFile): ts.Node[] {
  e = unwrap(e);
  if (isPersonRow(e, vars, sf)) return [e];
  if (ts.isConditionalExpression(e)) return [...rowsIn(e.whenTrue, vars, sf), ...rowsIn(e.whenFalse, vars, sf)];
  if (ts.isBinaryExpression(e)) return [...rowsIn(e.left, vars, sf), ...rowsIn(e.right, vars, sf)];
  if (ts.isArrayLiteralExpression(e)) return e.elements.flatMap((x) => rowsIn(x, vars, sf));
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.flatMap((p) => {
      if (ts.isPropertyAssignment(p)) return rowsIn(p.initializer, vars, sf);
      if (ts.isShorthandPropertyAssignment(p)) return isPersonRow(p.name, vars, sf) ? [p] : [];
      return [];
    });
  }
  return [];
}

function unitName(stmt: ts.Statement): string {
  if (ts.isFunctionDeclaration(stmt)) return stmt.name?.text ?? "(top level)";
  if (ts.isVariableStatement(stmt)) {
    const d = stmt.declarationList.declarations[0];
    return d && ts.isIdentifier(d.name) ? d.name.text : "(top level)";
  }
  return "(top level)";
}

/** Every hit in one file's text, by top-level unit. */
export function hitsIn(text: string, fileName = "x.ts"): Hit[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const hits: Hit[] = [];
  for (const stmt of sf.statements) {
    const unit = unitName(stmt);
    const vars = personVars(stmt, sf);
    const add = (kind: HitKind, node: ts.Node) =>
      hits.push({ unit, kind, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    const walk = (n: ts.Node, writeTarget = false) => {
      if (ts.isPropertyAccessExpression(n) && ADDRESS_FIELDS.has(n.name.text) && !writeTarget) add("read", n);
      else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && ADDRESS_FIELDS.has(n.argumentExpression.text) && !writeTarget) add("read", n);
      else if (ts.isObjectBindingPattern(n)) {
        for (const el of n.elements) if (ADDRESS_FIELDS.has(((el.propertyName ?? el.name) as ts.Identifier).text)) add("destructure", el);
      }
      else if (ts.isSpreadAssignment(n) && isPersonRow(n.expression, vars, sf)) add("spread", n);
      else if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && PUBLIC_WRAPPERS.has(n.expression.text)) {
        for (const arg of n.arguments) {
          if (!ts.isObjectLiteralExpression(arg)) continue;
          for (const p of arg.properties) {
            if (!p.name || (p.name as ts.Identifier).text !== "handler") continue;
            const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer)) ? p.initializer : null;
            if (fn) for (const r of returnedBy(fn)) for (const row of rowsIn(r, vars, sf)) add("return", row);
          }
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

/** `unit` -> how many hits it has, for one file's text. */
export function countsIn(text: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const h of hitsIn(text)) counts.set(h.unit, (counts.get(h.unit) ?? 0) + 1);
  return counts;
}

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

/** `file:unit` -> hit count, for every source file. Scanned once per process. */
export function scanSources(): Map<string, number> {
  const found = new Map<string, number>();
  for (const path of sourcePaths()) {
    const file = relative(ROOT, path);
    for (const [unit, n] of countsIn(readFileSync(path, "utf8"))) found.set(`${file}:${unit}`, n);
  }
  return found;
}
