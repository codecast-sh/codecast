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
//                copied: flagged, never passed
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
import { ROOT, Tree, type Source, type Tables, schemaFieldTables, tablesInType, unionOf, unwrap, validatorTable } from "./emailLeaks.tree.testkit";

export { ROOT };

export type HitKind = "read" | "destructure" | "spread" | "rest" | "return" | "unresolved";
export type Hit = { unit: string; kind: HitKind; line: number; pos: number; end: number };

// Names ending like an address that are settings or index names, not addresses.
const NOT_ADDRESSES = new Set(["hide_email", "match_people_by_email", "by_email"]);

/** A property name that holds an address: `email`, and a stored copy such as `author_email` or `alternate_emails`. */
export function isAddressName(name: string): boolean {
  return !NOT_ADDRESSES.has(name) && (name === "email" || /_emails?$/.test(name));
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows

/** What a value is: a users row or a list of them (R), something that holds one (H), something that may be one (U), or neither. */
type V = "R" | "H" | "U" | null;
const rank = (v: V) => (v === "R" ? 3 : v === "H" ? 2 : v === "U" ? 1 : 0);
const joinV = (...vs: V[]): V => vs.reduce<V>((a, b) => (rank(b) > rank(a) ? b : a), null);

type Def =
  | { kind: "init"; expr: ts.Expression; type?: ts.TypeNode }
  | { kind: "field"; source: ts.Expression; prop: string }
  | { kind: "rest"; source: ts.Expression }
  | { kind: "element"; source: ts.Expression; index?: number }
  | { kind: "param"; type?: ts.TypeNode }
  | { kind: "callback"; receiver: ts.Expression; method: string };

const LIST_KEEPERS = new Set(["filter", "slice", "sort", "toSorted", "toReversed", "reverse", "concat", "flat", "find", "findLast", "at", "pop", "shift", "splice", "values", "reduce", "flatMap"]);
const CALLBACK_METHODS = new Set(["map", "filter", "find", "findLast", "forEach", "flatMap", "some", "every", "reduce", "findIndex", "sort", "toSorted"]);
const DB_READERS = new Set(["collect", "first", "unique", "take", "paginate", "order", "filter", "withIndex", "withSearchIndex"]);
const COPIERS = new Set(["Object.assign", "structuredClone", "JSON.stringify", "Object.entries", "Object.values", "Object.fromEntries"]);
// Ids that come from a library the scan cannot read.
const KNOWN_ID_SOURCES = new Map([["getAuthUserId", "users"]]);
const MAX_DEPTH = 4;

/** The facts of one file's unit (a top-level statement) the analysis reads: definitions by name and the args validators. */
class Analysis {
  private defs = new Map<string, Def[]>();
  private argTables = new Map<string, { table: string; list: boolean }>();
  private argsNames = new Set<string>();
  private handled = new Set<ts.Node>();
  private memo = new Map<string, V>();
  private busy = new Set<string>();
  private fnMemo = new Map<ts.Node, V>();

  constructor(private tree: Tree, private src: Source, private fields: Map<string, Set<string>>, private depth: number, unit: ts.Node) {
    this.collect(unit);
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
      else if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) {
        const d = n.initializer.declarations[0];
        if (d) this.bindFor(d.name, n.expression);
      } else if (ts.isParameter(n) && !this.handled.has(n) && !this.paramIsCallback(n)) {
        if (ts.isIdentifier(n.name)) this.add(n.name.text, { kind: "param", type: n.type });
        else if (n.initializer === undefined) this.bindPatternParam(n.name, n.type);
      } else if (ts.isCallExpression(n)) {
        // The handler of a registered function: its args validators, and the name it calls them.
        const obj = n.arguments.find((a): a is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(a));
        const handler = obj?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "handler");
        const argsProp = obj?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "args");
        if (obj && handler && argsProp && ts.isPropertyAssignment(argsProp) && ts.isObjectLiteralExpression(argsProp.initializer)) {
          for (const p of argsProp.initializer.properties) {
            if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) {
              const t = validatorTable(p.initializer);
              if (t) this.argTables.set((p.name as ts.Identifier).text, t);
            }
          }
          const fn = ts.isMethodDeclaration(handler) ? handler : ts.isPropertyAssignment(handler) ? handler.initializer : null;
          if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn) || ts.isMethodDeclaration(fn))) {
            const second = fn.parameters[1];
            if (second) this.handled.add(second);
            if (second && ts.isIdentifier(second.name)) this.argsNames.add(second.name.text);
            else if (second) {
              for (const el of (second.name as ts.ObjectBindingPattern).elements) {
                if (ts.isIdentifier(el.name)) this.add(el.name.text, { kind: "field", source: ts.factory.createIdentifier("args"), prop: ((el.propertyName ?? el.name) as ts.Identifier).text });
              }
              this.argsNames.add("args");
            }
          }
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
        else if (d.kind === "param") tables.push(tablesInType(d.type, "Doc", this.src));
        else tables.push(undefined);
      }
      return unionOf(tables);
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
      const m = e.expression.name.text;
      const recv = unwrap(e.expression.expression);
      if (m === "get" && e.arguments.length === 1 && /(^|\.)db$/.test(recv.getText())) return this.tableOfId(e.arguments[0], depth + 1);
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
      return t ? new Set([t.table]) : undefined;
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
      else tables.push(undefined);
    }
    return unionOf(tables);
  }

  /** The tables of the ids in a list: `args.ids` validated as `v.array(v.id("users"))`. */
  private tableOfElement(list: ts.Expression, depth: number): Tables {
    list = unwrap(list);
    if (ts.isPropertyAccessExpression(list) && ts.isIdentifier(list.expression) && this.argsNames.has(list.expression.text)) {
      const t = this.argTables.get(list.name.text);
      return t?.list ? new Set([t.table]) : undefined;
    }
    if (ts.isIdentifier(list)) {
      const tables: Tables[] = [];
      for (const d of this.defs.get(list.text) ?? []) {
        tables.push(d.kind === "init" ? this.tableOfElement(d.expr, depth + 1) : d.kind === "field" ? this.tableOfElement(ts.factory.createPropertyAccessExpression(d.source, d.prop), depth + 1) : undefined);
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

  private functionNamed(name: string): { node: ts.Node; src: Source } | null {
    const local = this.src.defs.get(name);
    if (local) return { node: fnOf(local), src: this.src };
    const imp = this.src.imports.get(name);
    if (!imp) return null;
    const other = this.tree.load(imp.file);
    const def = other?.defs.get(imp.name);
    return other && def ? { node: fnOf(def), src: other } : null;
  }

  // ---- rows ----

  /** What an expression is. */
  verdict(e: ts.Expression, depth = 0): V {
    if (depth > 12) return null;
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
      return joinV(...e.elements.map((x) => (ts.isSpreadElement(x) ? this.verdict(x.expression, d) : this.hold(this.verdict(x, d)))));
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
      return base === "H" ? this.member(e.expression, e.name.text, d) ?? "H" : null;
    }
    if (ts.isElementAccessExpression(e)) {
      const base = this.verdict(e.expression, d);
      return base === "R" ? "R" : base;
    }
    if (ts.isSpreadElement(e)) return this.verdict(e.expression, d);
    if (ts.isCallExpression(e)) return this.verdictOfCall(e, depth);
    return null;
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
        vs.push(base === "H" ? "H" : null);
      } else if (d.kind === "callback") {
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
      // ctx.db.get(id): a users row when the id is one.
      if (m === "get" && e.arguments.length === 1 && /(^|\.)db$/.test(recv.getText())) {
        const t = this.tableOfId(e.arguments[0]);
        // Not a users row when users is not among the tables it can be, one when it is the only one, else unknown.
        return !t ? "U" : !t.has("users") ? null : t.size === 1 ? "R" : "U";
      }
      // ctx.db.query("users")...: the table is named.
      if (DB_READERS.has(m) || m === "query") {
        const t = this.queryTable(e);
        if (t !== undefined) return t === "users" ? "R" : t === null ? "U" : null;
      }
      if (m === "get" && e.arguments.length === 1) return this.verdict(recv, d); // a Map of rows
      if (m === "map" || m === "flatMap") return this.verdictOfCallback(e, recv, d);
      if (LIST_KEEPERS.has(m)) return this.verdict(recv, d);
      if (m === "all" && ts.isIdentifier(recv) && recv.text === "Promise") return e.arguments[0] ? this.verdict(e.arguments[0], d) : null;
      if (m === "from" && ts.isIdentifier(recv) && recv.text === "Array") return e.arguments[0] ? this.verdict(e.arguments[0], d) : null;
      // ctx.runQuery(api.module.name, ...): what that function returns
      if (/^run(Query|Mutation|Action)$/.test(m) && e.arguments[0]) return this.verdictOfApiRef(e.arguments[0], depth);
      return null;
    }
    if (ts.isIdentifier(c)) {
      if (c.text === "Promise" ) return null;
      const target = this.functionNamed(c.text);
      if (target && this.depth + depth < MAX_DEPTH + 4) return this.verdictOfFunction(target.node, target.src);
    }
    return null;
  }

  /** `ctx.db.query("users").withIndex(...).collect()`: the table named, null when the table is not a literal and could be users, undefined when not a db chain. */
  private queryTable(e: ts.Expression): string | null | undefined {
    e = unwrap(e);
    while (ts.isCallExpression(e)) {
      const c = e.expression;
      if (!ts.isPropertyAccessExpression(c)) return undefined;
      if (c.name.text === "query" && /(^|\.)db$/.test(unwrap(c.expression).getText())) {
        const a = e.arguments[0];
        if (a && ts.isStringLiteralLike(a)) return a.text;
        // A table passed in: it is not users when its declared type (a union of table names) leaves users out.
        const tables = a ? this.tablesOfParam(a) : null;
        return tables && !tables.has("users") ? "(other)" : null;
      }
      e = unwrap(c.expression);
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
    const cb = call.arguments[0];
    if (!cb || !(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb))) return null;
    const outs = returnsOf(cb).map((r) => this.verdict(r, depth + 1));
    return this.hold(joinV(...outs));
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
  verdictOfFunction(fn: ts.Node, src: Source): V {
    const cached = this.fnMemo.get(fn);
    if (cached !== undefined) return cached;
    this.fnMemo.set(fn, null); // a call cycle returns nothing
    const sub = new Analysis(this.tree, src, this.fields, this.depth + 1, fn);
    const v = joinV(...returnsOf(fn as ts.FunctionLikeDeclaration).map((r) => sub.verdict(r)));
    this.fnMemo.set(fn, v);
    return v;
  }
}

/** A top-level definition's function: the arrow, the declaration, or the handler of a registered function. */
function fnOf(def: ts.Node): ts.Node {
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
function returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] {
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

// ---------------------------------------------------------------------------------------------------------------------
// The scan

const isFunctionNode = (n: ts.Node): n is ts.FunctionLikeDeclaration => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);

/** The handler of a public function: a call that is not `internal*` whose object argument has a `handler`, or an `httpAction` callback. */
function publicHandler(call: ts.CallExpression): ts.FunctionLikeDeclaration | null {
  if (!ts.isIdentifier(call.expression)) return null;
  const name = call.expression.text;
  if (/^internal/.test(name)) return null;
  const obj = call.arguments.find((a): a is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(a));
  const handler = obj?.properties.find((p) => p.name && (p.name as ts.Identifier).text === "handler");
  if (handler) {
    const fn = ts.isMethodDeclaration(handler) ? handler : ts.isPropertyAssignment(handler) ? handler.initializer : null;
    return fn && isFunctionNode(fn) ? fn : null;
  }
  if (name === "httpAction") {
    const fn = call.arguments[0];
    return fn && isFunctionNode(fn) ? fn : null;
  }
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
    const add = (kind: HitKind, node: ts.Node) => hits.push({ unit, kind, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, pos: node.getStart(sf), end: node.getEnd() });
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
      } else if (ts.isCallExpression(n)) {
        if (COPIERS.has(calleeName(n))) for (const arg of n.arguments) flag("spread", arg, facts().verdict(arg));
        const handler = publicHandler(n);
        if (handler) for (const r of returnsOf(handler)) {
          flag("return", r, facts().verdict(r));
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
