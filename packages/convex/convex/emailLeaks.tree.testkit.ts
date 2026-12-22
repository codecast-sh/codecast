// The files the email-leak scan reads: a tree of parsed sources with their imports, the tables an id can name (from
// validators, the schema and type annotations). Syntax only, no type checker. A testkit (two dots), so the Convex
// bundler does not deploy it. emailLeaks.scan.testkit.ts builds the taint analysis on top.
import ts from "typescript";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const ROOT = import.meta.dir;

// ---------------------------------------------------------------------------------------------------------------------
// Files

export type Source = {
  path: string;
  sf: ts.SourceFile;
  /** imported name -> the file it comes from and the name it has there */
  imports: Map<string, { file: string; name: string }>;
  /** `import * as Users from "./users"`: the name and the file it stands for */
  namespaces: Map<string, string>;
  /** `export * from "./x"`: the files whose exports this file has too */
  stars: string[];
  /** top-level function or registered function by name */
  defs: Map<string, ts.Node>;
  /** top-level `type X = ...` by name */
  types: Map<string, ts.TypeNode>;
};

/** Files by path, and probe modules by the path they pretend to have. */
export class Tree {
  private sources = new Map<string, Source | null>();
  constructor(private virtual: Map<string, string>) {}

  /** The tree file a relative import points at, or null. */
  resolveImport(from: string, spec: string): string | null {
    // `@codecast/shared/contracts/x` is the shared package's source next to this folder's package: read to follow, never scanned.
    const shared = /^@codecast\/shared\/(.+)$/.exec(spec);
    if (!shared && !spec.startsWith(".")) return null;
    const base = shared ? resolve(ROOT, "../../shared", shared[1]) : resolve(dirname(from), spec);
    for (const c of [`${base}.ts`, join(base, "index.ts"), base]) {
      if (this.virtual.has(c) || (c.endsWith(".ts") && existsSync(c) && statSync(c).isFile())) return c;
    }
    return null;
  }

  load(path: string): Source | null {
    const cached = this.sources.get(path);
    if (cached !== undefined) return cached;
    let text: string | undefined = this.virtual.get(path);
    if (text === undefined) {
      try {
        text = readFileSync(path, "utf8");
      } catch {
        this.sources.set(path, null);
        return null;
      }
    }
    const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const src: Source = { path, sf, imports: new Map(), namespaces: new Map(), stars: [], defs: new Map(), types: new Map() };
    this.sources.set(path, src);
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && ts.isStringLiteralLike(st.moduleSpecifier) && st.importClause?.namedBindings && ts.isNamespaceImport(st.importClause.namedBindings)) {
        const file = this.resolveImport(path, st.moduleSpecifier.text);
        if (file) src.namespaces.set(st.importClause.namedBindings.name.text, file);
      } else if (ts.isImportDeclaration(st) && ts.isStringLiteralLike(st.moduleSpecifier) && st.importClause?.namedBindings && ts.isNamedImports(st.importClause.namedBindings)) {
        const file = this.resolveImport(path, st.moduleSpecifier.text);
        if (file) for (const el of st.importClause.namedBindings.elements) src.imports.set(el.name.text, { file, name: (el.propertyName ?? el.name).text });
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier) && !st.exportClause) {
        const file = this.resolveImport(path, st.moduleSpecifier.text);
        if (file) src.stars.push(file);
      } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && ts.isStringLiteralLike(st.moduleSpecifier) && st.exportClause && ts.isNamedExports(st.exportClause)) {
        // `export { a as b } from "./x"`: b is a's function, found in x.
        const file = this.resolveImport(path, st.moduleSpecifier.text);
        if (file) for (const el of st.exportClause.elements) if (!src.imports.has(el.name.text)) src.imports.set(el.name.text, { file, name: (el.propertyName ?? el.name).text });
      } else if (ts.isTypeAliasDeclaration(st)) src.types.set(st.name.text, st.type);
      else if (ts.isFunctionDeclaration(st) && st.name) src.defs.set(st.name.text, st);
      else if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) src.defs.set(d.name.text, d.initializer);
      }
    }
    return src;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Ids and tables

/** `v.id("users")` anywhere in a validator expression: every table it can name, and whether it is a list of ids. */
export function validatorTable(e: ts.Expression): { tables: Set<string>; list: boolean } | null {
  e = unwrap(e);
  if (!ts.isCallExpression(e)) return null;
  const callee = e.expression;
  if (!ts.isPropertyAccessExpression(callee) || !ts.isIdentifier(callee.expression) || callee.expression.text !== "v") return null;
  const name = callee.name.text;
  const a0 = e.arguments[0];
  if (name === "id") return a0 && ts.isStringLiteralLike(a0) ? { tables: new Set([a0.text]), list: false } : null;
  if (name === "array") {
    const inner = a0 ? validatorTable(a0) : null;
    return inner ? { tables: inner.tables, list: true } : null;
  }
  if (name === "optional" || name === "nullable") return a0 ? validatorTable(a0) : null;
  if (name === "union") {
    // Every id of the union counts: `v.union(v.id("users"), v.id("teams"))` can be either table.
    const tables = new Set<string>();
    let list = false;
    for (const arg of e.arguments) {
      const t = validatorTable(arg);
      if (!t) continue;
      for (const table of t.tables) tables.add(table);
      list ||= t.list;
    }
    return tables.size ? { tables, list } : null;
  }
  return null;
}

const SCHEMA_FILES = ["schema.ts"];

/** field name -> the tables its `v.id(...)` points at, across every table of the schema (and the split-out table files). */
export function schemaFieldTables(tree: Tree): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const files = new Set<string>();
  for (const f of SCHEMA_FILES) {
    const src = tree.load(join(ROOT, f));
    if (!src) continue;
    files.add(src.path);
    for (const imp of src.imports.values()) files.add(imp.file);
  }
  for (const file of files) {
    const src = tree.load(file);
    if (!src) continue;
    const walk = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "defineTable") {
        const visit = (m: ts.Node) => {
          if (ts.isPropertyAssignment(m) && (ts.isIdentifier(m.name) || ts.isStringLiteralLike(m.name))) {
            const t = validatorTable(m.initializer);
            if (t) {
              const key = (m.name as ts.Identifier).text;
              const into = out.get(key) ?? out.set(key, new Set()).get(key)!;
              for (const table of t.tables) into.add(table);
            }
          }
          ts.forEachChild(m, visit);
        };
        visit(n);
      }
      ts.forEachChild(n, walk);
    };
    walk(src.sf);
  }
  return out;
}

export function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(e) || ts.isAwaitExpression(e) || ts.isNonNullExpression(e) ||
    ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)
  ) e = e.expression;
  return e;
}

export type Tables = Set<string> | undefined;
export const unionOf = (xs: Tables[]): Tables => (xs.length === 0 || xs.some((x) => !x) ? undefined : new Set(xs.flatMap((x) => [...x!])));

/** The tables an `Id<"users">` or `Doc<"users">` (a literal, a union of them, or an alias of one) names, when the type is one. */
export function tablesInType(node: ts.TypeNode | undefined, ctor: "Id" | "Doc", src: Source): Tables {
  if (!node) return undefined;
  const literals = (t: ts.TypeNode, depth: number): Set<string> | undefined => {
    if (depth > 4) return undefined;
    if (ts.isLiteralTypeNode(t) && ts.isStringLiteralLike(t.literal)) return new Set([t.literal.text]);
    if (ts.isParenthesizedTypeNode(t)) return literals(t.type, depth + 1);
    if (ts.isUnionTypeNode(t)) return unionOf(t.types.map((x) => literals(x, depth + 1)));
    if (ts.isTypeReferenceNode(t) && ts.isIdentifier(t.typeName)) {
      const alias = src.types.get(t.typeName.text);
      return alias ? literals(alias, depth + 1) : undefined;
    }
    return undefined;
  };
  const found: Tables[] = [];
  const walk = (n: ts.Node) => {
    if (ts.isIndexedAccessTypeNode(n)) return; // Doc<"users">["_id"] is one field of a row, not a row
    if (ts.isTypeReferenceNode(n) && ts.isIdentifier(n.typeName) && n.typeName.text === ctor && n.typeArguments?.[0]) found.push(literals(n.typeArguments[0], 0));
    ts.forEachChild(n, walk);
  };
  walk(node);
  return unionOf(found);
}
