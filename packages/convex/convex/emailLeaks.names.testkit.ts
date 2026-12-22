// Vocabulary of the email-leak scan's analysis: the verdicts, what a name is defined as, the method and call lists the
// rules consult, and the small syntax helpers around registered functions. A testkit (two dots), so the Convex bundler
// does not deploy it. emailLeaks.rows.testkit.ts holds the analysis itself and re-exports what the scan driver reads.
import ts from "typescript";
import { type Source, type Tables, tablesInType, unwrap } from "./emailLeaks.tree.testkit";

/** What a value is: a users row or a list of them (R), something that holds one (H), something that may be one (U), or neither. */
export type V = "R" | "H" | "U" | null;
export const rank = (v: V) => (v === "R" ? 3 : v === "H" ? 2 : v === "U" ? 1 : 0);
/** A row placed inside an object or an array literal is held. */
export const hold = (v: V): V => (v === "R" ? "H" : v);
/** What a declared `Doc<...>` type says of a value: undefined when no such type is declared. */
export const typedV = (doc: Tables): V | undefined => (doc?.has("users") ? (doc.size === 1 ? "R" : "U") : doc && null);
export const joinV = (...vs: V[]): V => vs.reduce<V>((a, b) => (rank(b) > rank(a) ? b : a), null);

export type Def =
  | { kind: "init"; expr: ts.Expression; type?: ts.TypeNode }
  | { kind: "field"; source: ts.Expression; prop: string }
  | { kind: "rest"; source: ts.Expression }
  | { kind: "element"; source: ts.Expression; index?: number }
  | { kind: "param"; type?: ts.TypeNode }
  | { kind: "callback"; receiver: ts.Expression; method: string }
  // `out.push(x)`, `seen.add(x)`, `byId.set(k, x)`, `out.key = x`: what `out` holds now includes x.
  | { kind: "added"; value: ts.Expression }
  // A function declared inside the unit (`function load(id) {...}`), and what a caller says a named callback's parameter is.
  | { kind: "fn"; node: ts.FunctionLikeDeclaration }
  | { kind: "seed"; seed: Seed };

/** What a caller passes for a parameter: its verdict, and for an object spelled out the verdict of each member. */
export type Seed = { v: V; fields?: Map<string, V>; rest?: V };

export const LIST_KEEPERS = new Set(["filter", "slice", "sort", "toSorted", "toReversed", "reverse", "concat", "flat", "find", "findLast", "at", "pop", "shift", "splice", "values", "reduce", "flatMap"]);
export const CALLBACK_METHODS = new Set(["map", "filter", "find", "findLast", "forEach", "flatMap", "some", "every", "reduce", "findIndex", "sort", "toSorted", "then"]);
export const DB_READERS = new Set(["collect", "first", "unique", "take", "paginate", "order", "filter", "withIndex", "withSearchIndex"]);
// Methods only a query has: a receiver of one that the scan cannot trace to a table is unresolved, not passed.
export const DB_ONLY = new Set(["collect", "first", "unique", "take", "paginate", "order", "withIndex", "withSearchIndex"]);
// What puts a value into a variable without a declaration: `out.push(x)` adds each argument, `byId.set(k, x)` its second.
export const ADDERS = new Map<string, number>([["push", 0], ["unshift", 0], ["add", 0], ["set", 1], ["splice", 2]]);
export const ASSIGNMENTS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
export const COPIERS = new Set(["Object.assign", "structuredClone", "JSON.stringify", "Object.entries", "Object.values", "Object.fromEntries"]);
// Ids that come from a library the scan cannot read.
export const KNOWN_ID_SOURCES = new Map([["getAuthUserId", "users"]]);
export const MAX_DEPTH = 4;
// Calls a users row may go into without the scan following them: a conversion, a log, the naming helper's own file.
export const HARMLESS_FUNCTIONS = new Set(["String", "Number", "Boolean", "parseInt", "parseFloat", "isNaN", "Symbol", "BigInt"]);
export const HARMLESS_OBJECTS: Record<string, Set<string>> = {
  console: new Set(["log", "info", "warn", "error", "debug", "trace"]),
  Math: new Set(["max", "min", "abs", "floor", "ceil", "round"]),
  Object: new Set(["keys", "assign", "entries", "values", "fromEntries"]),
  JSON: new Set(["stringify"]),
  Array: new Set(["from", "isArray", "of"]),
  Promise: new Set(["all", "allSettled", "race", "any", "resolve"]),
};
// Methods whose effect on a row the scan models itself (a list's methods, a Map's, a promise's), or that only compare.
export const KNOWN_METHODS = new Set([...CALLBACK_METHODS, ...LIST_KEEPERS, ...ADDERS.keys(), "get", "has", "delete", "clear", "includes", "indexOf", "lastIndexOf", "join", "keys", "values", "entries", "at", "toString", "catch", "finally", "hasOwnProperty"]);
// Methods that call a function they are given with each element: a named callback has to be one the scan can find.
// The query builder: what a query chain or an index filter is called on is never a row, rows only come out of it.
export const QUERY_METHODS = new Set(["query", "collect", "first", "unique", "take", "paginate", "order", "withIndex", "withSearchIndex", "eq", "neq", "gt", "gte", "lt", "lte", "field", "and", "or", "not", "search", "normalizeId"]);
// A string method on a receiver: what it is called on is a string, not a row, whatever the scan thought of its field.
export const STRING_METHODS = new Set(["toLowerCase", "toUpperCase", "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "startsWith", "endsWith", "localeCompare", "padStart", "padEnd", "charAt", "substring", "normalize", "toFixed", "toISOString", "getTime"]);
export const HARMLESS_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet", "Date", "Error", "RegExp", "URL", "URLSearchParams"]);
export const PREDICATE_METHODS = new Set(["filter", "find", "findLast", "forEach", "some", "every", "findIndex", "sort", "toSorted"]);


/** The object argument of a call that registers a function (it has a `handler`), if it is one. */
export function registrationOf(call: ts.CallExpression): ts.ObjectLiteralExpression | null {
  const obj = call.arguments.find((a): a is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(a));
  return obj?.properties.some((p) => p.name && (p.name as ts.Identifier).text === "handler") ? obj : null;
}

/** The function literal a handler is: itself, or the function argument of a wrapper call around it. */
export function literalHandler(e: ts.Node | undefined): ts.FunctionLikeDeclaration | null {
  if (!e) return null;
  if (ts.isMethodDeclaration(e)) return e;
  if (!ts.isExpression(e)) return null;
  e = unwrap(e);
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
  if (ts.isCallExpression(e)) for (const a of e.arguments) { const f = literalHandler(a); if (f) return f; }
  return null;
}

/** `out` of `out.list[0].x`: the variable a write or a push lands in. */
export function rootIdentifier(e: ts.Expression): string | null {
  e = unwrap(e);
  while (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = unwrap(e.expression);
  return ts.isIdentifier(e) ? e.text : null;
}

/** A top-level definition's function: the arrow, the declaration, or the handler of a registered function. */
export function fnOf(def: ts.Node): ts.Node {
  if (ts.isCallExpression(def)) {
    const obj = def.arguments.find((a): a is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(a));
    const handler = obj?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "handler");
    if (handler && ts.isPropertyAssignment(handler)) return handler.initializer;
    if (handler && ts.isMethodDeclaration(handler)) return handler;
    const fnArg = def.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a));
    if (fnArg) return fnArg;
  }
  return def;
}

/** The expressions a function hands back, not looking into functions nested in it. */
export function returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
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

export const isFunctionLiteral = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n);

export const isFunctionNode = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);

/** Whether a function's parameter is declared as a users row, so the function's own scan sees what it does with it. */
export function paramTakesRow(fn: ts.FunctionLikeDeclaration, index: number, src: Source): boolean {
  const p = fn.parameters[Math.min(index, fn.parameters.length - 1)];
  if (!p || (index >= fn.parameters.length && !p.dotDotDotToken)) return false;
  let t = p.type;
  if (t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && src.types.has(t.typeName.text)) t = src.types.get(t.typeName.text);
  return !!tablesInType(t, "Doc", src)?.has("users");
}

/** A function with a body: a declaration, an arrow, a function expression or a method. */
export const isFunctionDecl = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isFunctionDeclaration(n) || isFunctionNode(n);

/** The functions a name's definitions are when all of them are (`const load = async (id) => ...`, `function load(id) {...}`), or null. */
export function localFunctionsIn(defs: Def[]): ts.FunctionLikeDeclaration[] | null {
  const out: ts.FunctionLikeDeclaration[] = [];
  for (const d of defs) {
    if (d.kind === "fn") out.push(d.node);
    else if (d.kind === "init" && (ts.isArrowFunction(unwrap(d.expr)) || ts.isFunctionExpression(unwrap(d.expr)))) out.push(unwrap(d.expr) as ts.FunctionLikeDeclaration);
    else return null;
  }
  return out.length ? out : null;
}

// Names ending like an address that are settings or index names, not addresses.
const NOT_ADDRESSES = new Set(["hide_email", "match_people_by_email", "by_email"]);

/** A property name that holds an address: `email`, and a stored copy such as `author_email` or `alternate_emails`. */
export function isAddressName(name: string): boolean {
  return !NOT_ADDRESSES.has(name) && (name === "email" || /_emails?$/.test(name));
}
