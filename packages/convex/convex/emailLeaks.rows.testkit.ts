// What a value is, for the email-leak scan: the taint analysis that says whether an expression is a users row, a list
// of them, something that holds one, or something that may be one. Syntax only, no type checker. A testkit (two dots),
// so the Convex bundler does not deploy it. emailLeaks.scan.testkit.ts walks the tree and asks it.
import ts from "typescript";
import { join } from "node:path";
import { ROOT, Tree, type Source, type Tables, tablesInType, unionOf, unwrap, validatorTable } from "./emailLeaks.tree.testkit";

/** What a value is: a users row or a list of them (R), something that holds one (H), something that may be one (U), or neither. */
export type V = "R" | "H" | "U" | null;
const rank = (v: V) => (v === "R" ? 3 : v === "H" ? 2 : v === "U" ? 1 : 0);
const joinV = (...vs: V[]): V => vs.reduce<V>((a, b) => (rank(b) > rank(a) ? b : a), null);

type Def =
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
type Seed = { v: V; fields?: Map<string, V>; rest?: V };

const LIST_KEEPERS = new Set(["filter", "slice", "sort", "toSorted", "toReversed", "reverse", "concat", "flat", "find", "findLast", "at", "pop", "shift", "splice", "values", "reduce", "flatMap"]);
const CALLBACK_METHODS = new Set(["map", "filter", "find", "findLast", "forEach", "flatMap", "some", "every", "reduce", "findIndex", "sort", "toSorted", "then"]);
const DB_READERS = new Set(["collect", "first", "unique", "take", "paginate", "order", "filter", "withIndex", "withSearchIndex"]);
// Methods only a query has: a receiver of one that the scan cannot trace to a table is unresolved, not passed.
const DB_ONLY = new Set(["collect", "first", "unique", "take", "paginate", "order", "withIndex", "withSearchIndex"]);
// What puts a value into a variable without a declaration: `out.push(x)` adds each argument, `byId.set(k, x)` its second.
const ADDERS = new Map<string, number>([["push", 0], ["unshift", 0], ["add", 0], ["set", 1], ["splice", 2]]);
const ASSIGNMENTS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
export const COPIERS = new Set(["Object.assign", "structuredClone", "JSON.stringify", "Object.entries", "Object.values", "Object.fromEntries"]);
// Ids that come from a library the scan cannot read.
const KNOWN_ID_SOURCES = new Map([["getAuthUserId", "users"]]);
const MAX_DEPTH = 4;
// Calls a users row may go into without the scan following them: a conversion, a log, the naming helper's own file.
const HARMLESS_FUNCTIONS = new Set(["String", "Number", "Boolean", "parseInt", "parseFloat", "isNaN", "Symbol", "BigInt"]);
const HARMLESS_OBJECTS: Record<string, Set<string>> = {
  console: new Set(["log", "info", "warn", "error", "debug", "trace"]),
  Math: new Set(["max", "min", "abs", "floor", "ceil", "round"]),
  Object: new Set(["keys", "assign", "entries", "values", "fromEntries"]),
  JSON: new Set(["stringify"]),
  Array: new Set(["from", "isArray", "of"]),
  Promise: new Set(["all", "allSettled", "race", "any", "resolve"]),
};
// Methods whose effect on a row the scan models itself (a list's methods, a Map's, a promise's), or that only compare.
const KNOWN_METHODS = new Set([...CALLBACK_METHODS, ...LIST_KEEPERS, ...ADDERS.keys(), "get", "has", "delete", "clear", "includes", "indexOf", "lastIndexOf", "join", "keys", "values", "entries", "at", "toString", "catch", "finally", "hasOwnProperty"]);
// Methods that call a function they are given with each element: a named callback has to be one the scan can find.
// The query builder: what a query chain or an index filter is called on is never a row, rows only come out of it.
const QUERY_METHODS = new Set(["query", "collect", "first", "unique", "take", "paginate", "order", "withIndex", "withSearchIndex", "eq", "neq", "gt", "gte", "lt", "lte", "field", "and", "or", "not", "search", "normalizeId"]);
// A string method on a receiver: what it is called on is a string, not a row, whatever the scan thought of its field.
const STRING_METHODS = new Set(["toLowerCase", "toUpperCase", "trim", "trimStart", "trimEnd", "split", "replace", "replaceAll", "startsWith", "endsWith", "localeCompare", "padStart", "padEnd", "charAt", "substring", "normalize", "toFixed", "toISOString", "getTime"]);
const HARMLESS_CONSTRUCTORS = new Set(["Map", "Set", "WeakMap", "WeakSet", "Date", "Error", "RegExp", "URL", "URLSearchParams"]);
const PREDICATE_METHODS = new Set(["filter", "find", "findLast", "forEach", "some", "every", "findIndex", "sort", "toSorted"]);

/** The facts of one file's unit (a top-level statement) the analysis reads: definitions by name and the args validators. */
export class Analysis {
  private defs = new Map<string, Def[]>();
  private argTables = new Map<string, { tables: Set<string>; list: boolean }>();
  private argsNames = new Set<string>();
  private handled = new Set<ts.Node>();
  private memo = new Map<string, V>();
  private busy = new Set<string>();
  private fnMemo = new Map<ts.Node, V>();

  /** `registered`: the call that registers `unit` as its handler, when the unit is a function the call names by identifier. */
  constructor(private tree: Tree, private src: Source, private fields: Map<string, Set<string>>, private depth: number, unit: ts.Node, registered?: ts.CallExpression, seeds?: Seed[]) {
    if (registered) this.registerArgs(registered, unit as ts.FunctionLikeDeclaration);
    this.collect(unit);
    // A named callback called with rows: its parameters are what the caller passes.
    if (seeds && ts.isFunctionLike(unit)) unit.parameters.forEach((p, i) => { if (ts.isIdentifier(p.name) && seeds[i]?.v) this.add(p.name.text, { kind: "seed", seed: seeds[i] }); });
  }

  /** The args validators of a registered function, and the name its handler calls them (`args`, or a destructuring of it). */
  private registerArgs(call: ts.CallExpression, fn: ts.FunctionLikeDeclaration) {
    const argsProp = registrationOf(call)?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "args");
    // `args: sharedArgs` or a spread inside it names no table here, so an id read off it is unresolved.
    if (argsProp && ts.isPropertyAssignment(argsProp) && ts.isObjectLiteralExpression(argsProp.initializer)) {
      for (const p of argsProp.initializer.properties) {
        if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) {
          const found = validatorTable(p.initializer);
          if (found) this.argTables.set((p.name as ts.Identifier).text, found);
        }
      }
    }
    const second = fn.parameters[1];
    if (!second) return;
    this.handled.add(second);
    if (ts.isIdentifier(second.name)) this.argsNames.add(second.name.text);
    else {
      for (const el of (second.name as ts.ObjectBindingPattern).elements) {
        if (ts.isIdentifier(el.name)) this.add(el.name.text, { kind: "field", source: ts.factory.createIdentifier("args"), prop: ((el.propertyName ?? el.name) as ts.Identifier).text });
      }
      this.argsNames.add("args");
    }
  }

  private add(name: string, def: Def) {
    (this.defs.get(name) ?? this.defs.set(name, []).get(name)!).push(def);
  }

  private bindPattern(p: ts.BindingName, source: ts.Expression, type?: ts.TypeNode) {
    if (ts.isIdentifier(p)) return this.add(p.text, { kind: "init", expr: source, type });
    if (ts.isObjectBindingPattern(p)) {
      for (const el of p.elements) {
        if (el.dotDotDotToken) {
          if (ts.isIdentifier(el.name)) this.add(el.name.text, { kind: "rest", source });
        } else if (ts.isIdentifier(el.name)) {
          const prop = ((el.propertyName ?? el.name) as ts.Identifier).text;
          this.add(el.name.text, { kind: "field", source, prop });
        }
      }
    } else {
      p.elements.forEach((el, index) => {
        if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) this.add(el.name.text, { kind: "element", source, index: el.dotDotDotToken ? undefined : index });
      });
    }
  }

  private collect(unit: ts.Node) {
    const walk = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && n.initializer) this.bindPattern(n.name, n.initializer, n.type);
      // `let person: Doc<"users"> | null;` says what person is, whatever is assigned to it later.
      else if (ts.isVariableDeclaration(n) && !n.initializer && n.type && ts.isIdentifier(n.name) && !ts.isForInStatement(n.parent.parent) && !ts.isForOfStatement(n.parent.parent)) this.add(n.name.text, { kind: "param", type: n.type });
      else if (ts.isBinaryExpression(n) && ASSIGNMENTS.has(n.operatorToken.kind)) this.bindAssignment(n);
      else if (ts.isFunctionDeclaration(n) && n.name && n !== unit) this.add(n.name.text, { kind: "fn", node: n });
      else if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
        const d = n.initializer.declarations[0];
        if (d) this.bindFor(d.name, n.expression);
      } else if (ts.isParameter(n) && !this.handled.has(n) && !this.paramIsCallback(n)) {
        if (ts.isIdentifier(n.name)) this.add(n.name.text, { kind: "param", type: n.type });
        else if (n.initializer === undefined) this.bindPatternParam(n.name, n.type);
      } else if (ts.isCallExpression(n)) {
        // The handler of a registered function: its args validators, and the name it calls them.
        const handler = registrationOf(n)?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "handler");
        const fn = handler ? literalHandler(ts.isMethodDeclaration(handler) ? handler : ts.isPropertyAssignment(handler) ? handler.initializer : undefined) : null;
        if (fn) this.registerArgs(n, fn);
        // `out.push(x)` and its kind add what `out` holds.
        if (ts.isPropertyAccessExpression(n.expression) && ADDERS.has(n.expression.name.text)) {
          const root = rootIdentifier(n.expression.expression);
          if (root) for (const arg of n.arguments.slice(ADDERS.get(n.expression.name.text)!, n.expression.name.text === "set" ? 2 : undefined)) this.add(root, { kind: "added", value: arg });
        }
        // A callback's first parameter is an element of what it was called on.
        if (ts.isPropertyAccessExpression(n.expression) && CALLBACK_METHODS.has(n.expression.name.text)) {
          const cb = n.arguments[0];
          if (cb && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) {
            const isReduce = n.expression.name.text === "reduce";
            const p = cb.parameters[isReduce ? 1 : 0];
            if (p && ts.isIdentifier(p.name)) this.add(p.name.text, { kind: "callback", receiver: n.expression.expression, method: n.expression.name.text });
            else if (p) this.bindPatternParam(p.name, undefined);
          }
        }
      }
      ts.forEachChild(n, walk);
    };
    walk(unit);
    for (const a of ["args"]) if (this.argTables.size) this.argsNames.add(a);
  }

  /** `x = e`, `x ??= e`, `[a, b] = e`, `({ a } = e)` define the names on the left. `x.k = e` and `x[k] = e` add to x. */
  private bindAssignment(n: ts.BinaryExpression) {
    const left = unwrap(n.left);
    if (ts.isIdentifier(left)) this.add(left.text, { kind: "init", expr: n.right });
    else if (ts.isArrayLiteralExpression(left)) {
      left.elements.forEach((el, index) => { if (ts.isIdentifier(el)) this.add(el.text, { kind: "element", source: n.right, index }); });
    } else if (ts.isObjectLiteralExpression(left)) {
      for (const p of left.properties) {
        if (ts.isShorthandPropertyAssignment(p)) this.add(p.name.text, { kind: "field", source: n.right, prop: p.name.text });
        else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) this.add(p.initializer.text, { kind: "field", source: n.right, prop: p.name.text });
      }
    } else {
      const root = rootIdentifier(left);
      if (root) this.add(root, { kind: "added", value: n.right });
    }
  }

  /** `const [a, b] = await Promise.all([x, y])` or `= [x, y]`: the expression that `a` is, when the source is spelled out. */
  private tupleElement(source: ts.Expression, index: number | undefined): ts.Expression | null {
    if (index === undefined) return null;
    let e = unwrap(source);
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "all" && e.arguments[0]) e = unwrap(e.arguments[0]);
    if (!ts.isArrayLiteralExpression(e) || e.elements.some((x) => ts.isSpreadElement(x))) return null;
    return e.elements[index] ?? null;
  }

  private bindFor(name: ts.BindingName, source: ts.Expression) {
    if (ts.isIdentifier(name)) this.add(name.text, { kind: "callback", receiver: source, method: "for-of" });
    else if (ts.isArrayBindingPattern(name)) for (const el of name.elements) if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) this.add(el.name.text, { kind: "callback", receiver: source, method: "for-of-entry" });
  }

  private bindPatternParam(p: ts.BindingName, _type: ts.TypeNode | undefined) {
    if (!ts.isObjectBindingPattern(p)) return;
    for (const el of p.elements) if (ts.isIdentifier(el.name) && !el.dotDotDotToken) this.add(el.name.text, { kind: "param" });
  }

  /** A parameter that is the first of a `.map(...)`-style callback is bound by `callback`, not as a plain parameter. */
  private paramIsCallback(p: ts.ParameterDeclaration): boolean {
    const fn = p.parent;
    const call = fn.parent;
    return (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isCallExpression(call) && call.arguments[0] === fn &&
      ts.isPropertyAccessExpression(call.expression) && CALLBACK_METHODS.has(call.expression.name.text) && fn.parameters[call.expression.name.text === "reduce" ? 1 : 0] === p;
  }

  // ---- ids ----

  /** The tables an id expression may point at, or undefined when the scan cannot tell. */
  tableOfId(e: ts.Expression, depth = 0): Tables {
    if (depth > MAX_DEPTH) return undefined;
    if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
      const t = tablesInType(e.type, "Id", this.src);
      if (t) return t;
    }
    e = unwrap(e);
    if (ts.isConditionalExpression(e)) return unionOf([this.tableOfId(e.whenTrue, depth + 1), this.tableOfId(e.whenFalse, depth + 1)]);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
      return unionOf([this.tableOfId(e.left, depth + 1), this.tableOfId(e.right, depth + 1)]);
    }
    if (ts.isIdentifier(e)) return this.tableOfIdName(e.text, depth);
    if (ts.isPropertyAccessExpression(e)) return this.tableOfField(e.expression, e.name.text, depth);
    if (ts.isElementAccessExpression(e)) {
      const base = unwrap(e.expression);
      if (ts.isPropertyAccessExpression(base)) return this.tableOfField(base.expression, base.name.text, depth);
      return undefined;
    }
    if (ts.isCallExpression(e)) {
      const c = e.expression;
      // ctx.db.normalizeId("users", x), ctx.db.insert("wallets", ...)
      if (ts.isPropertyAccessExpression(c) && (c.name.text === "normalizeId" || c.name.text === "insert") && e.arguments[0]) {
        return ts.isStringLiteralLike(e.arguments[0]) ? new Set([e.arguments[0].text]) : this.tablesOfParam(e.arguments[0]) ?? undefined;
      }
      if (ts.isIdentifier(c)) {
        const known = KNOWN_ID_SOURCES.get(c.text);
        if (known) return new Set([known]);
        return this.tableOfFunctionResult(c.text, depth);
      }
    }
    return undefined;
  }

  /** The tables `ctx.db.get(id)` or `ctx.db.get("users", id)` may read: the table named, else the table of the id. */
  private tableOfGet(call: ts.CallExpression, depth: number): Tables {
    if (call.arguments.length === 2) {
      const named = call.arguments[0];
      return ts.isStringLiteralLike(named) ? new Set([named.text]) : this.tablesOfParam(named) ?? undefined;
    }
    return this.tableOfId(call.arguments[0], depth);
  }

  /** The tables a row (or a list of rows) may come from, or undefined when the scan cannot tell. */
  private rowTable(e: ts.Expression, depth: number): Tables {
    if (depth > MAX_DEPTH + 4) return undefined;
    e = unwrap(e);
    if (ts.isConditionalExpression(e)) return unionOf([this.rowTable(e.whenTrue, depth + 1), this.rowTable(e.whenFalse, depth + 1)]);
    if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
      return unionOf([this.rowTable(e.left, depth + 1), this.rowTable(e.right, depth + 1)]);
    }
    if (ts.isElementAccessExpression(e)) return this.rowTable(e.expression, depth + 1);
    if (ts.isIdentifier(e)) {
      const tables: Tables[] = [];
      for (const d of this.defs.get(e.text) ?? []) {
        if (d.kind === "init") tables.push(tablesInType(d.type, "Doc", this.src) ?? this.rowTable(d.expr, depth + 1));
        else if (d.kind === "element") tables.push(this.rowTable(this.tupleElement(d.source, d.index) ?? d.source, depth + 1));
        else if (d.kind === "rest") tables.push(this.rowTable(d.source, depth + 1));
        else if (d.kind === "callback") tables.push(this.rowTable(d.receiver, depth + 1));
        else if (d.kind === "added") tables.push(this.rowTable(d.value, depth + 1));
        else if (d.kind === "param") tables.push(tablesInType(d.type, "Doc", this.src));
        else tables.push(undefined);
      }
      return unionOf(tables);
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const m = e.expression.name.text;
      const recv = unwrap(e.expression.expression);
      if (m === "get" && (e.arguments.length === 1 || e.arguments.length === 2) && this.isDb(recv)) return this.tableOfGet(e, depth + 1);
      const q = this.queryTable(e);
      if (typeof q === "string") return new Set([q]);
      if (LIST_KEEPERS.has(m) || m === "get") return this.rowTable(recv, depth + 1);
      if (m === "all" && ts.isIdentifier(recv) && recv.text === "Promise" && e.arguments[0]) return this.rowTable(e.arguments[0], depth + 1);
    }
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) return this.rowTableOfFunctionResult(e.expression.text, depth);
    return undefined;
  }

  /** The tables of the row a local or imported function returns, from its annotation or its returns. */
  private rowTableOfFunctionResult(name: string, depth: number): Tables {
    const target = this.functionNamed(name);
    if (!target || this.depth + depth > MAX_DEPTH + 4) return undefined;
    const fn = target.node as ts.FunctionLikeDeclaration;
    const fromType = tablesInType(fn.type, "Doc", target.src);
    if (fromType) return fromType;
    const sub = new Analysis(this.tree, target.src, this.fields, this.depth + depth + 1, fn);
    return unionOf(returnsOf(fn).map((r) => sub.rowTable(r, 1)));
  }

  private tableOfField(base: ts.Expression, prop: string, depth: number): Tables {
    base = unwrap(base);
    if (prop === "_id") return this.rowTable(base, depth + 1);
    if (ts.isIdentifier(base) && this.argsNames.has(base.text)) {
      const t = this.argTables.get(prop);
      return t ? new Set(t.tables) : undefined;
    }
    const tables = this.fields.get(prop);
    return tables ? new Set(tables) : undefined;
  }

  private tableOfIdName(name: string, depth: number): Tables {
    const tables: Tables[] = [];
    for (const d of this.defs.get(name) ?? []) {
      if (d.kind === "init") tables.push(this.tableOfId(d.expr, depth + 1));
      else if (d.kind === "param") tables.push(tablesInType(d.type, "Id", this.src));
      else if (d.kind === "field") tables.push(this.tableOfField(d.source, d.prop, depth + 1));
      else if (d.kind === "callback") tables.push(this.tableOfElement(d.receiver, depth + 1));
      else if (d.kind === "added") continue; // what a list holds is not what the name is
      else tables.push(undefined);
    }
    return unionOf(tables);
  }

  /** The tables of the ids in a list: `args.ids` validated as `v.array(v.id("users"))`. */
  private tableOfElement(list: ts.Expression, depth: number): Tables {
    list = unwrap(list);
    if (ts.isPropertyAccessExpression(list) && ts.isIdentifier(list.expression) && this.argsNames.has(list.expression.text)) {
      const t = this.argTables.get(list.name.text);
      return t?.list ? new Set(t.tables) : undefined;
    }
    if (ts.isIdentifier(list)) {
      const tables: Tables[] = [];
      for (const d of this.defs.get(list.text) ?? []) {
        // `const ids = []` holds nothing yet: what is pushed into it says.
        if (d.kind === "init" && ts.isArrayLiteralExpression(unwrap(d.expr)) && (unwrap(d.expr) as ts.ArrayLiteralExpression).elements.length === 0) continue;
        tables.push(
          d.kind === "init" ? this.tableOfElement(d.expr, depth + 1)
            : d.kind === "field" ? this.tableOfElement(ts.factory.createPropertyAccessExpression(d.source, d.prop), depth + 1)
              : d.kind === "added" ? this.tableOfId(d.value, depth + 1)
                : undefined,
        );
      }
      return unionOf(tables);
    }
    return undefined;
  }

  /** The tables of the id a local or imported function returns, from its annotation or its returns. */
  private tableOfFunctionResult(name: string, depth: number): Tables {
    const target = this.functionNamed(name);
    if (!target || this.depth + depth > MAX_DEPTH) return undefined;
    const fn = target.node as ts.FunctionLikeDeclaration;
    const fromType = tablesInType(fn.type, "Id", target.src);
    if (fromType) return fromType;
    const sub = new Analysis(this.tree, target.src, this.fields, this.depth + depth + 1, fn);
    return unionOf(returnsOf(fn).map((r) => sub.tableOfId(r, 1)));
  }

  /** The function a name stands for, here or imported. */
  functionNamed(name: string): { node: ts.Node; src: Source } | null {
    const local = this.src.defs.get(name);
    if (local) return { node: fnOf(local), src: this.src };
    const imp = this.src.imports.get(name);
    return imp ? this.exportedFunction(imp.file, imp.name, 0) : null;
  }

  /** The function a file exports under a name: defined there, re-exported (`export { f } from`, `import { f }; export { f }`) or starred (`export * from`). */
  private exportedFunction(file: string, name: string, hop: number): { node: ts.Node; src: Source } | null {
    const other = this.tree.load(file);
    if (!other || hop > 4) return null;
    const def = other.defs.get(name);
    if (def) return { node: fnOf(def), src: other };
    const again = other.imports.get(name);
    if (again) return this.exportedFunction(again.file, again.name, hop + 1);
    for (const star of other.stars) {
      const found = this.exportedFunction(star, name, hop + 1);
      if (found) return found;
    }
    return null;
  }

  // ---- rows ----

  /** What an expression is. */
  verdict(e: ts.Expression, depth = 0): V {
    if (depth > 12) return null;
    // `[] as Doc<"users">[]` says what it is, whatever it holds.
    if (ts.isAsExpression(e) || ts.isTypeAssertionExpression(e)) {
      const doc = tablesInType(e.type, "Doc", this.src);
      if (doc?.has("users")) return doc.size === 1 ? "R" : "U";
    }
    e = unwrap(e);
    const d = depth + 1;
    if (ts.isIdentifier(e)) return this.verdictOfName(e.text, depth);
    if (ts.isConditionalExpression(e)) return joinV(this.verdict(e.whenTrue, d), this.verdict(e.whenFalse, d));
    if (ts.isBinaryExpression(e)) {
      const k = e.operatorToken.kind;
      if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.AmpersandAmpersandToken) return joinV(this.verdict(e.left, d), this.verdict(e.right, d));
      if (k === ts.SyntaxKind.EqualsToken) return this.verdict(e.right, d);
      return null;
    }
    if (ts.isArrayLiteralExpression(e)) {
      return joinV(...e.elements.map((x) => (ts.isSpreadElement(x) ? this.verdict(x.expression, d) : this.verdict(x, d))));
    }
    if (ts.isObjectLiteralExpression(e)) {
      return joinV(...e.properties.map((p) => {
        if (ts.isPropertyAssignment(p)) return this.hold(this.verdict(p.initializer, d));
        if (ts.isShorthandPropertyAssignment(p)) return this.hold(this.verdictOfName(p.name.text, depth));
        if (ts.isSpreadAssignment(p)) return this.hold(this.verdict(p.expression, d));
        return null;
      }));
    }
    if (ts.isPropertyAccessExpression(e)) {
      const base = this.verdict(e.expression, d);
      // A field of a row is not a row. A field of something that holds one may be, unless the object is spelled out.
      // `.page` of a paginated users query is its rows.
      if (e.name.text === "page" && (base === "R" || base === "U")) return base;
      // A field of the args object is a validated value, not a row.
      if (ts.isIdentifier(unwrap(e.expression)) && this.argsNames.has((unwrap(e.expression) as ts.Identifier).text)) return null;
      if (base !== "H") return null;
      const m = this.member(e.expression, e.name.text, d);
      return m === undefined ? "H" : m; // undefined: the object is not spelled out, so the field may be a row
    }
    if (ts.isElementAccessExpression(e)) {
      const base = this.verdict(e.expression, d);
      return base === "R" ? "R" : base;
    }
    if (ts.isSpreadElement(e)) return this.verdict(e.expression, d);
    if (ts.isCallExpression(e)) return this.verdictOfCall(e, depth);
    if (ts.isNewExpression(e)) return this.verdictOfNew(e, d);
    return null;
  }

  /** `new Map(rows.map(...))`, `new Set(users)`: what the argument is. `new Map<Id<"users">, Doc<"users">>()`: what the type says. */
  private verdictOfNew(e: ts.NewExpression, depth: number): V {
    if (!ts.isIdentifier(e.expression) || !["Map", "Set", "WeakMap", "WeakSet"].includes(e.expression.text)) return null;
    for (const arg of e.typeArguments ?? []) {
      const doc = tablesInType(arg, "Doc", this.src);
      if (doc?.has("users")) return doc.size === 1 ? "R" : "U";
    }
    return e.arguments?.[0] ? this.verdict(e.arguments[0], depth) : null;
  }

  /** What `e.name` is, when `e` is an object spelled out here (or built by a function of the tree). undefined when it cannot be told. */
  private member(e: ts.Expression, name: string, depth: number): V | undefined {
    if (depth > 12) return undefined;
    e = unwrap(e);
    const d = depth + 1;
    if (ts.isObjectLiteralExpression(e)) {
      let spreads = false;
      const found: V[] = [];
      for (const p of e.properties) {
        if (ts.isSpreadAssignment(p)) spreads = true;
        else if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name) {
          if (ts.isPropertyAssignment(p)) found.push(this.verdict(p.initializer, d));
          else if (ts.isShorthandPropertyAssignment(p)) found.push(this.verdictOfName(p.name.text, depth));
          else found.push(null);
        }
      }
      if (found.length) return joinV(...found);
      return spreads ? undefined : null;
    }
    if (ts.isConditionalExpression(e)) {
      const a = this.member(e.whenTrue, name, d);
      const b = this.member(e.whenFalse, name, d);
      return a === undefined || b === undefined ? undefined : joinV(a, b);
    }
    if (ts.isIdentifier(e)) {
      const out: V[] = [];
      const defs = this.defs.get(e.text) ?? [];
      if (defs.length === 0) return undefined;
      // A parameter the caller passed an object literal for: what that object says of this member.
      // One it passed without saying what is in it says nothing of a member: a holder's field is taken for a scalar.
      const seeded = defs.find((x): x is Extract<Def, { kind: "seed" }> => x.kind === "seed");
      if (seeded) return seeded.seed.fields ? seeded.seed.fields.get(name) ?? seeded.seed.rest ?? null : null;
      for (const def of defs) {
        if (def.kind !== "init") return undefined;
        const m = this.member(def.expr, name, d);
        if (m === undefined) return undefined;
        out.push(m);
      }
      return joinV(...out);
    }
    if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
      const target = this.functionNamed(e.expression.text);
      if (!target || this.depth + depth >= MAX_DEPTH + 4) return undefined;
      const sub = new Analysis(this.tree, target.src, this.fields, this.depth + depth + 1, target.node);
      const rets = returnsOf(target.node as ts.FunctionLikeDeclaration);
      if (rets.length === 0) return undefined;
      const out: V[] = [];
      for (const r of rets) {
        const m = sub.member(r, name, 1);
        if (m === undefined) return undefined;
        out.push(m);
      }
      return joinV(...out);
    }
    return undefined;
  }

  /** A row placed inside an object or an array literal is held. */
  private hold(v: V): V {
    return v === "R" ? "H" : v;
  }

  private verdictOfName(name: string, depth: number): V {
    const key = name;
    if (this.memo.has(key)) return this.memo.get(key)!;
    if (this.busy.has(key)) return null;
    this.busy.add(key);
    const vs: V[] = [];
    for (const d of this.defs.get(name) ?? []) {
      if (d.kind === "init") {
        // A declared `Doc<"signals">` says what the row is, whatever it was got with.
        const doc = tablesInType(d.type, "Doc", this.src);
        vs.push(doc ? (doc.has("users") ? (doc.size === 1 ? "R" : "U") : null) : this.verdict(d.expr, depth + 1));
      }
      else if (d.kind === "param") {
        const doc = tablesInType(d.type, "Doc", this.src);
        vs.push(doc && doc.has("users") ? (doc.size === 1 ? "R" : "U") : null);
      } else if (d.kind === "rest") vs.push(this.verdict(d.source, depth + 1));
      else if (d.kind === "element") {
        const one = this.tupleElement(d.source, d.index);
        vs.push(this.verdict(one ?? d.source, depth + 1));
      }
      else if (d.kind === "field") {
        const base = this.verdict(d.source, depth + 1);
        vs.push(base === "H" ? "H" : d.prop === "page" && (base === "R" || base === "U") ? base : null);
      } else if (d.kind === "added") vs.push(this.verdict(d.value, depth + 1));
      else if (d.kind === "seed") vs.push(d.seed.v);
      else if (d.kind === "callback") {
        const base = this.verdict(d.receiver, depth + 1);
        vs.push(d.method === "for-of-entry" ? (base === "R" || base === "H" ? "H" : base) : base === "R" ? "R" : base);
      }
    }
    this.busy.delete(key);
    const v = joinV(...vs);
    this.memo.set(key, v);
    return v;
  }

  private verdictOfCall(e: ts.CallExpression, depth: number): V {
    const c = e.expression;
    const d = depth + 1;
    if (ts.isPropertyAccessExpression(c)) {
      const m = c.name.text;
      const recv = unwrap(c.expression);
      // `Users.load(...)` of `import * as Users`: the function of that file.
      const nsFile = ts.isIdentifier(recv) ? this.src.namespaces.get(recv.text) : undefined;
      if (nsFile) {
        const other = this.tree.load(nsFile);
        const def = other?.defs.get(m);
        if (other && def && this.depth + depth < MAX_DEPTH + 4) return this.verdictOfFunction(fnOf(def), other);
        return null;
      }
      // ctx.db.get(id): a users row when the id is one.
      if (m === "get" && (e.arguments.length === 1 || e.arguments.length === 2) && this.isDb(recv)) {
        const t = this.tableOfGet(e, 0);
        // Not a users row when users is not among the tables it can be, one when it is the only one, else unknown.
        return !t ? "U" : !t.has("users") ? null : t.size === 1 ? "R" : "U";
      }
      // ctx.db.query("users")...: the table is named.
      if (DB_READERS.has(m) || m === "query") {
        const t = this.queryTable(e);
        if (t !== undefined) return t === "users" ? "R" : t === null ? "U" : null;
        // A query only a query has, on something the scan cannot trace to a table (a parameter, a call): unresolved.
        if (DB_ONLY.has(m)) return "U";
      }
      // A promise: `.then(cb)` is what the callback returns, `.catch` and `.finally` what the receiver is.
      if (m === "catch" || m === "finally") return this.verdict(recv, d);
      if (m === "then") {
        const cb = e.arguments[0] ? unwrap(e.arguments[0]) : null;
        if (!cb) return this.verdict(recv, d);
        if (isFunctionNode(cb)) return joinV(...returnsOf(cb).map((r) => this.verdict(r, d)));
        return this.verdict(recv, d) ? "U" : null; // a callback named elsewhere is not followed
      }
      if (m === "get" && e.arguments.length === 1) return this.verdict(recv, d); // a Map of rows
      if (m === "concat") return joinV(this.verdict(recv, d), ...e.arguments.map((a) => this.verdict(a, d)));
      if (m === "map" || m === "flatMap") return this.verdictOfCallback(e, recv, d);
      if (LIST_KEEPERS.has(m)) return this.verdict(recv, d);
      if (m === "all" && ts.isIdentifier(recv) && recv.text === "Promise") return e.arguments[0] ? this.verdict(e.arguments[0], d) : null;
      // `allSettled` answers { status, value } objects, so the rows are held, not bare.
      if ((m === "allSettled" || m === "race" || m === "any") && ts.isIdentifier(recv) && recv.text === "Promise") return e.arguments[0] ? this.hold(this.verdict(e.arguments[0], d)) : null;
      if (m === "from" && ts.isIdentifier(recv) && recv.text === "Array") return e.arguments[0] ? this.verdict(e.arguments[0], d) : null;
      // ctx.runQuery(api.module.name, ...): what that function returns
      if (/^run(Query|Mutation|Action)$/.test(m) && e.arguments[0]) return this.verdictOfApiRef(e.arguments[0], depth);
      return null;
    }
    if (ts.isIdentifier(c)) {
      if (c.text === "Promise" ) return null;
      // A function declared inside the handler: what its returns are, judged here, with its parameters' own types.
      const local = this.localFunctions(c.text);
      if (local) return this.verdictOfLocal(c.text, local, d);
      const target = this.functionNamed(c.text);
      if (target && this.depth + depth < MAX_DEPTH + 4) {
        // Called with a row, its parameter is that row: `pick(roster, handle)` of `(list, h) => list.find(...)` hands one back.
        const seeds = e.arguments.map((a): Seed => (this.rowArg(a) ? this.seedOf(a) : { v: null }));
        if (seeds.some((x) => x.v) && ts.isFunctionLike(target.node)) {
          const sub = new Analysis(this.tree, target.src, this.fields, this.depth + depth + 1, target.node, undefined, seeds);
          return joinV(...returnsOf(target.node as ts.FunctionLikeDeclaration).map((r) => sub.verdict(r)));
        }
        return this.verdictOfFunction(target.node, target.src);
      }
    }
    return null;
  }

  /** `ctx.db.query("users").withIndex(...).collect()`: the table named, null when the table is not a literal and could be users, undefined when not a db chain. */
  private queryTable(e: ts.Expression, seen = new Set<string>()): string | null | undefined {
    e = unwrap(e);
    while (ts.isCallExpression(e)) {
      const c = e.expression;
      if (!ts.isPropertyAccessExpression(c)) return undefined;
      if (c.name.text === "query" && this.isDb(c.expression)) {
        const a = e.arguments[0];
        if (a && ts.isStringLiteralLike(a)) return a.text;
        // A table passed in: it is not users when its declared type (a union of table names) leaves users out.
        const tables = a ? this.tablesOfParam(a) : null;
        return tables && !tables.has("users") ? "(other)" : null;
      }
      e = unwrap(c.expression);
    }
    // `(a ? q1 : q2).order("desc")`: both branches must name a table.
    if (ts.isConditionalExpression(e)) {
      const both = [this.queryTable(e.whenTrue, seen), this.queryTable(e.whenFalse, seen)];
      if (both.some((x) => x === undefined)) return undefined;
      if (both[0] === both[1]) return both[0];
      return both.some((x) => x === null || x === "users") ? null : "(other)";
    }
    // A query held in a variable: its definitions say the table.
    if (ts.isIdentifier(e) && !seen.has(e.text)) {
      seen.add(e.text);
      let defs = this.defs.get(e.text) ?? [];
      // `q` is also the index builder's parameter in `withIndex("i", (q) => q.eq(...))`: a parameter of the same name does not make the query unknown.
      if (defs.some((d) => d.kind === "init")) defs = defs.filter((d) => d.kind !== "param");
      if (defs.length === 0 || defs.some((d) => d.kind !== "init")) return undefined;
      const tables = defs.map((d) => this.queryTable((d as Extract<Def, { kind: "init" }>).expr, seen)).filter((x) => x !== undefined);
      if (tables.length === 0) return undefined;
      if (tables.every((x) => x === "users")) return "users";
      return tables.some((x) => x === null || x === "users") ? null : "(other)";
    }
    return undefined;
  }

  /** The table names a parameter's declared type allows, when it is a union of string literals or an alias of one. */
  tablesOfParam(e: ts.Expression): Set<string> | null {
    e = unwrap(e);
    if (!ts.isIdentifier(e)) return null;
    const defs = (this.defs.get(e.text) ?? []).filter((d): d is Extract<Def, { kind: "param" }> => d.kind === "param");
    if (defs.length !== 1 || !defs[0].type) return null;
    const out = new Set<string>();
    const visit = (t: ts.TypeNode, depth: number): boolean => {
      if (depth > 4) return false;
      if (ts.isLiteralTypeNode(t) && ts.isStringLiteralLike(t.literal)) return !!out.add(t.literal.text);
      if (ts.isUnionTypeNode(t)) return t.types.every((x) => visit(x, depth + 1));
      if (ts.isParenthesizedTypeNode(t)) return visit(t.type, depth + 1);
      if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
        const alias = this.src.types.get(t.typeName.text);
        return !!alias && visit(alias, depth + 1);
      }
      return false;
    };
    return visit(defs[0].type, 0) ? out : null;
  }

  private verdictOfCallback(call: ts.CallExpression, recv: ts.Expression, depth: number): V {
    const cb = call.arguments[0] ? unwrap(call.arguments[0]) : undefined;
    if (!cb) return null;
    // `rows.map(withRole)`, `ids.map(load)`: a function named elsewhere is followed when the scan can find it, else a maybe-row.
    if (ts.isIdentifier(cb)) return this.verdictOfNamedCallback(cb.text, recv, depth);
    if (!(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return this.verdict(recv, depth + 1) ? "U" : null;
    const outs = returnsOf(cb).map((r) => this.verdict(r, depth + 1));
    return joinV(...outs);
  }

  /** The functions a name stands for when it is declared inside the unit (`const load = async (id) => ...`, `function load(id) {...}`), or null. */
  private localFunctions(name: string): ts.FunctionLikeDeclaration[] | null {
    const defs = this.defs.get(name) ?? [];
    const out: ts.FunctionLikeDeclaration[] = [];
    for (const d of defs) {
      if (d.kind === "fn") out.push(d.node);
      else if (d.kind === "init" && (ts.isArrowFunction(unwrap(d.expr)) || ts.isFunctionExpression(unwrap(d.expr)))) out.push(unwrap(d.expr) as ts.FunctionLikeDeclaration);
      else return null;
    }
    return out.length ? out : null;
  }

  private localBusy = new Set<string>();
  private verdictOfLocal(name: string, fns: ts.FunctionLikeDeclaration[], depth: number): V {
    if (this.localBusy.has(name)) return null;
    this.localBusy.add(name);
    const v = joinV(...fns.flatMap((f) => returnsOf(f)).map((r) => this.verdict(r, depth + 1)));
    this.localBusy.delete(name);
    return v;
  }

  /** A row or a list of rows, or an object or array spelled out here that holds one. A variable that only holds one somewhere is too vague. */
  private rowArg(a: ts.Expression): boolean {
    if (ts.isSpreadElement(a)) return false;
    const v = this.verdict(a);
    return v === "R" || (v === "H" && (ts.isObjectLiteralExpression(unwrap(a)) || ts.isArrayLiteralExpression(unwrap(a))));
  }

  private seedOf(a: ts.Expression): Seed {
    const v = this.verdict(a);
    const e = unwrap(a);
    if (v !== "H" || !ts.isObjectLiteralExpression(e)) return { v };
    const fields = new Map<string, V>();
    let rest: V = null;
    for (const p of e.properties) {
      if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) fields.set(p.name.text, this.verdict(p.initializer));
      else if (ts.isShorthandPropertyAssignment(p)) fields.set(p.name.text, this.verdict(p.name));
      else if (ts.isSpreadAssignment(p)) rest = joinV(rest, this.verdict(p.expression));
    }
    return { v, fields, rest };
  }

  private leakMemo = new Map<string, boolean>();
  /** Whether a function called with these parameter verdicts hands a row back, spreads or copies one, or passes one to a call the scan cannot follow. */
  private leaksParams(fn: ts.Node, src: Source, seeds: Seed[], depth: number): boolean {
    if (!ts.isFunctionLike(fn) || !fn.body || this.depth + depth >= MAX_DEPTH + 4) return true;
    const key = `${src.path}:${fn.pos}:${seeds.map((s) => s.v + (s.fields ? JSON.stringify([...s.fields]) + s.rest : "")).join(",")}`;
    const known = this.leakMemo.get(key);
    if (known !== undefined) return known;
    this.leakMemo.set(key, false); // a call cycle leaks what the rest of it leaks
    const sub = new Analysis(this.tree, src, this.fields, this.depth + depth + 1, fn, undefined, seeds);
    const row = (e: ts.Expression) => sub.verdict(e) !== null;
    // What it returns is the caller's business: verdictOfCall seeds the call the same way and follows the result.
    let leak = false;
    const walk = (n: ts.Node) => {
      if (leak) return;
      if ((ts.isSpreadElement(n) || ts.isSpreadAssignment(n)) && row(n.expression)) leak = true;
      else if (ts.isObjectBindingPattern(n) && n.elements.some((el) => el.dotDotDotToken) && ts.isVariableDeclaration(n.parent) && n.parent.initializer && row(n.parent.initializer)) leak = true;
      else if (ts.isCallExpression(n) && COPIERS.has(n.expression.getText()) && n.arguments.some(row)) leak = true;
      else if ((ts.isCallExpression(n) || ts.isNewExpression(n)) && !COPIERS.has(n.expression.getText()) && sub.rowIntoUnknownCall(n)) leak = true;
      if (!leak) ts.forEachChild(n, walk);
    };
    ts.forEachChild(fn.body, walk);
    this.leakMemo.set(key, leak);
    return leak;
  }

  /** Whether a function's parameter is declared as a users row, so the function's own scan sees what it does with it. */
  private paramTakesRow(fn: ts.FunctionLikeDeclaration, index: number, src: Source): boolean {
    const p = fn.parameters[Math.min(index, fn.parameters.length - 1)];
    if (!p || (index >= fn.parameters.length && !p.dotDotDotToken)) return false;
    let t = p.type;
    if (t && ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName) && src.types.has(t.typeName.text)) t = src.types.get(t.typeName.text);
    return !!tablesInType(t, "Doc", src)?.has("users");
  }

  private verdictOfNamedCallback(name: string, recv: ts.Expression, depth: number): V {
    if (HARMLESS_FUNCTIONS.has(name)) return null; // rows.map(String)
    const recvV = this.verdict(recv, depth + 1);
    const local = this.localFunctions(name);
    if (local) {
      // The callback's parameter is the receiver's element: it is known only when its own type says so.
      if (recvV && !local.every((f) => this.paramTakesRow(f, 0, this.src))) return "U";
      return this.verdictOfLocal(name, local, depth);
    }
    const target = this.functionNamed(name);
    if (target && ts.isFunctionLike(target.node) && this.depth + depth < MAX_DEPTH + 4) {
      const sub = new Analysis(this.tree, target.src, this.fields, this.depth + depth + 1, target.node, undefined, [{ v: recvV === "H" ? "R" : recvV }]); // a list that holds rows (the map of a get) has a row for each element
      return joinV(...returnsOf(target.node as ts.FunctionLikeDeclaration).map((r) => sub.verdict(r)));
    }
    return recvV ? "U" : null;
  }

  /** Whether an expression is the database handle: `ctx.db`, `db`, or a name that was given one. */
  private isDb(e: ts.Expression, depth = 0): boolean {
    e = unwrap(e);
    if (/(^|\.)db$/.test(e.getText())) return true;
    if (!ts.isIdentifier(e) || depth > 3) return false;
    const defs = this.defs.get(e.text) ?? [];
    return defs.length > 0 && defs.every((d) => (d.kind === "init" && this.isDb(d.expr, depth + 1)) || (d.kind === "field" && d.prop === "db"));
  }

  /**
   * The general rule. A call is unresolved when a value known to hold a users row is passed to it, or is its receiver,
   * and the scan neither follows the call nor knows it to be harmless. Followed is a function of the tree whose
   * parameter is declared as a users row (its own scan sees what it does with it), a method the scan models, a
   * named callback it can find, a Map or Set, the naming helper's file. Harmless is the short lists at the top.
   */
  rowIntoUnknownCall(call: ts.CallExpression | ts.NewExpression): string | null {
    const args = [...(call.arguments ?? [])];
    // A row or a list of rows, or an object or array spelled out here that holds one. A variable that only holds
    // one somewhere (a scope, a roster object) is too vague to say a call takes the row.
    const isRow = (a: ts.Expression) => this.rowArg(a);
    const rowAt = args.map((a, i) => (isRow(a) ? i : -1)).filter((i) => i >= 0);
    const callee = unwrap(call.expression);
    const recvRow = ts.isPropertyAccessExpression(callee) && this.verdict(callee.expression) === "R";
    if (rowAt.length === 0 && !recvRow) return null;
    const seeds = args.map((a, i): Seed => (rowAt.includes(i) ? this.seedOf(a) : { v: null }));
    // A function of the tree is followed when its own scan sees the row (the parameter is declared as one) or
    // when, called with the row, it hands none back, spreads none and passes none to a call the scan cannot follow.
    const takes = (fn: ts.Node, src: Source) => ts.isFunctionLike(fn) && (rowAt.every((i) => this.paramTakesRow(fn, i, src)) || !this.leaksParams(fn, src, seeds, 1));
    if (ts.isNewExpression(call)) return ts.isIdentifier(callee) && HARMLESS_CONSTRUCTORS.has(callee.text) ? null : "a constructor";
    if (ts.isIdentifier(callee)) {
      if (HARMLESS_FUNCTIONS.has(callee.text)) return null;
      if (this.src.imports.get(callee.text)?.file.endsWith("/lib/personNaming.ts")) return null;
      const local = this.localFunctions(callee.text);
      if (local) return local.every((f) => takes(f, this.src)) ? null : "a local function that leaks the row";
      const target = this.functionNamed(callee.text);
      if (!target) return "a function the scan cannot find";
      return takes(target.node, target.src) ? null : "a function that leaks the row";
    }
    if (!ts.isPropertyAccessExpression(callee)) return "a callee that is not a name";
    const recv = unwrap(callee.expression);
    const m = callee.name.text;
    if (ts.isIdentifier(recv)) {
      if (HARMLESS_OBJECTS[recv.text]?.has(m)) return null;
      const nsFile = this.src.namespaces.get(recv.text);
      if (nsFile) {
        const other = this.tree.load(nsFile);
        const def = other?.defs.get(m);
        if (!other || !def) return "a namespace member the scan cannot find";
        return takes(fnOf(def), other) ? null : "a namespace member that leaks the row";
      }
    }
    // ctx.runQuery(api.module.name, ...): the callee is a registered function, scanned as its own unit.
    if (/^run(Query|Mutation|Action)$/.test(m) && args[0] && /^(api|internal)\./.test(unwrap(args[0]).getText())) return null;
    if (m === "runAfter" || m === "runAt") return args[1] && /^(api|internal)\./.test(unwrap(args[1]).getText()) ? null : "a scheduled call";
    if (QUERY_METHODS.has(m) || STRING_METHODS.has(m)) return null;
    if (!KNOWN_METHODS.has(m)) return "a method the scan does not model";
    // A method that calls a named function with each element: the function has to be one the scan can find.
    const cb = args[0] ? unwrap(args[0]) : undefined;
    const callsBack = PREDICATE_METHODS.has(m) || m === "map" || m === "flatMap" || m === "reduce";
    if (recvRow && cb && callsBack && ts.isIdentifier(cb) && HARMLESS_FUNCTIONS.has(cb.text)) return null;
    if (recvRow && cb && callsBack && ts.isIdentifier(cb)) return this.localFunctions(cb.text) || this.functionNamed(cb.text) ? null : "a named callback the scan cannot find";
    if (recvRow && cb && callsBack && !isFunctionLiteral(cb)) return "a callback that is not a function or a name";
    return null;
  }

  /** The result of `api.module.fn` or `internal.module.fn`, read from the function itself. */
  private verdictOfApiRef(ref: ts.Expression, depth: number): V {
    const parts: string[] = [];
    let n = unwrap(ref);
    while (ts.isPropertyAccessExpression(n)) {
      parts.unshift(n.name.text);
      n = unwrap(n.expression);
    }
    if (!ts.isIdentifier(n) || !["api", "internal"].includes(n.text) || parts.length < 2) return null;
    const file = join(ROOT, ...parts.slice(0, -1)) + ".ts";
    const other = this.tree.load(file);
    const def = other?.defs.get(parts[parts.length - 1]);
    if (!other || !def || this.depth + depth >= MAX_DEPTH + 4) return null;
    return this.verdictOfFunction(fnOf(def), other);
  }

  /** What a function returns, with its own facts: its returns, judged in its own file. */
  verdictOfFunction(fn: ts.Node, src: Source, registered?: ts.CallExpression): V {
    const cached = this.fnMemo.get(fn);
    if (cached !== undefined) return cached;
    this.fnMemo.set(fn, null); // a call cycle returns nothing
    const sub = new Analysis(this.tree, src, this.fields, this.depth + 1, fn, registered);
    const v = joinV(...returnsOf(fn as ts.FunctionLikeDeclaration).map((r) => sub.verdict(r)));
    this.fnMemo.set(fn, v);
    return v;
  }
}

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

const isFunctionLiteral = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n);

export const isFunctionNode = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);
