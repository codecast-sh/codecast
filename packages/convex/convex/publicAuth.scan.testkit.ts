// Which public functions and HTTP routes never ask who is calling.
//
// This deployment has no gate in front of its functions: whoever can reach it can call every public query, mutation,
// action and route by name. Each one has to ask for itself. The list of them comes from the loaded modules (every
// export Convex would register, every route on the router), so none can be missed by how it is written. For each, the
// source is followed from its handler through the helpers and function references it uses, looking for a place that
// asks who the caller is. One that reaches none is open, and publicAuth.guard.test.ts wants it classified.
//
// What this does not see: a function that asks and then ignores the answer, or asks about the wrong row. Being
// absent from the open list means the question is asked, not that the answer is used well.
//
// Syntax only, on the tree emailLeaks.tree.testkit.ts parses. A testkit (two dots), so the bundler skips it.
import ts from "typescript";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { ROOT, Tree, unwrap, type Source } from "./emailLeaks.tree.testkit";

// These wrappers hide an ended identity but refuse nobody. Follow the handler's own checks.
const WRAPS = new Set(["withLiveSignIn", "liveSignInMutation"]);

/** Naming one of these is asking who the caller is. */
export const ASKS = new Set([
  "getAuthUserId", "getAuthSessionId", "getUserIdentity",
  "verifyApiToken", "deviceTokenCaller", "getUserOrToken", "requireUserOrToken", "platformGetUserOrToken",
]);

export type PublicFunction = { file: string; name: string; kind: "query" | "mutation" | "action" };

/** Every public function the deployment registers, from the modules themselves. */
export async function publicFunctions(modules: Record<string, () => Promise<unknown>>): Promise<PublicFunction[]> {
  const out: PublicFunction[] = [];
  for (const [path, load] of Object.entries(modules)) {
    if (path.startsWith("./_generated/")) continue;
    for (const [name, fn] of Object.entries((await load()) as Record<string, any>)) {
      if (fn?.isPublic !== true) continue;
      const kind = fn.isQuery ? "query" : fn.isMutation ? "mutation" : fn.isAction ? "action" : null;
      if (kind) out.push({ file: path.slice(2), name, kind });
    }
  }
  return out.sort((a, b) => idOf(a).localeCompare(idOf(b)));
}

/** "users.getCurrentUser", "assistant/turns.send": the name a client calls, with a dot before the export. */
export const idOf = (f: { file: string; name: string }) => `${f.file.replace(/\.ts$/, "")}.${f.name}`;

const PLATFORM = join(ROOT, "../../../platform/packages");

/** The tree, following `@platform/<package>/<entry>` into the vendored source as well: half the askers live there. */
class PlatformTree extends Tree {
  override resolveImport(from: string, spec: string): string | null {
    const m = /^@platform\/([^/]+)(?:\/(.+))?$/.exec(spec);
    if (!m) return super.resolveImport(from, spec);
    const src = join(PLATFORM, m[1], "src");
    const entry = m[2] ? join(src, m[2]) : join(src, "index");
    return [`${entry}.ts`, join(entry, "index.ts")].find((c) => existsSync(c) && statSync(c).isFile()) ?? null;
  }
}

/** What a `const x = ...` in an enclosing block holds, for a name used inside it. */
function localConst(id: ts.Identifier): ts.Expression | undefined {
  for (let up: ts.Node | undefined = id.parent; up; up = up.parent) {
    if (!ts.isBlock(up)) continue;
    for (const st of up.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.name.text === id.text) return d.initializer;
    }
  }
  return undefined;
}

type Node = { src: Source; node: ts.Node };

export type RouteSite = { file: string; /** as written, or empty when it is computed or a wrapper's */ method: string; path: string; pattern: string | null; at: Node; /** what the loops around the registration go over */ loops: Node[] };

export class AuthScan {
  readonly tree: Tree;
  constructor(virtual: Map<string, string> = new Map()) {
    this.tree = new PlatformTree(virtual);
  }

  /** The definition a name stands for in a file: its own, an imported one, or one a star export passes on. */
  private lookup(file: string, name: string, seen = new Set<string>()): Node | null {
    if (seen.has(`${file}#${name}`)) return null;
    seen.add(`${file}#${name}`);
    const src = this.tree.load(file);
    if (!src) return null;
    const own = src.defs.get(name) ?? this.destructured(src, name);
    if (own) return { src, node: own };
    const imported = src.imports.get(name);
    if (imported) return this.lookup(imported.file, imported.name, seen);
    for (const star of src.stars) {
      const hit = this.lookup(star, name, seen);
      if (hit) return hit;
    }
    return null;
  }

  /** The export `name` of what `from` loads, when that is an `import("./x")`. */
  private loaded(src: Source, from: ts.Expression, name: string): Node | null {
    from = unwrap(from);
    if (!ts.isCallExpression(from) || from.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
    const spec = from.arguments[0];
    const file = spec && ts.isStringLiteralLike(spec) ? this.tree.resolveImport(src.path, spec.text) : null;
    return file ? this.lookup(file, name) : null;
  }

  /** `(await import("./x")).name`: the export it reads, so a handler loaded on first use is followed too. */
  private dynamicMember(src: Source, e: ts.PropertyAccessExpression): Node | null {
    return this.loaded(src, e.expression, e.name.text);
  }

  /** A name a block around it took out of an import it loads: `const { a } = await import("./x")`, or one of several in `const [{ a }, { b }] = await Promise.all([import("./x"), import("./y")])`. */
  private dynamicBinding(src: Source, id: ts.Identifier): Node | null {
    for (let up: ts.Node | undefined = id.parent; up; up = up.parent) {
      if (!ts.isBlock(up)) continue;
      for (const d of up.statements.flatMap((st) => (ts.isVariableStatement(st) ? [...st.declarationList.declarations] : []))) {
        if (!d.initializer) continue;
        const from = unwrap(d.initializer);
        const all = ts.isCallExpression(from) && from.expression.getText() === "Promise.all" && from.arguments[0] && ts.isArrayLiteralExpression(from.arguments[0]) ? from.arguments[0].elements : null;
        const pairs: [ts.BindingName, ts.Expression | undefined][] = all && ts.isArrayBindingPattern(d.name)
          ? d.name.elements.flatMap((e, i) => (ts.isBindingElement(e) ? [[e.name, all[i]] as [ts.BindingName, ts.Expression | undefined]] : []))
          : [[d.name, from]];
        for (const [names, file] of pairs) {
          const hit = file && ts.isObjectBindingPattern(names) ? names.elements.find((e) => ts.isIdentifier(e.name) && e.name.text === id.text) : undefined;
          if (hit) return this.loaded(src, file!, (hit.propertyName ?? hit.name).getText());
        }
      }
    }
    return null;
  }

  /** `export const { a, b } = make(...)`: what makes `a`. */
  private destructured(src: Source, name: string): ts.Node | null {
    for (const st of src.sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        if (ts.isObjectBindingPattern(d.name) && d.initializer && d.name.elements.some((e) => ts.isIdentifier(e.name) && e.name.text === name)) return d.initializer;
      }
    }
    return null;
  }

  /**
   * `internal.a.b.fn` or `api.a.fn`: the function it names, also through a cast (`(internal as any).a.fn`) or a local
   * name for either root or one of its modules (`const internalApi = internal as any`).
   */
  private reference(src: Source, e: ts.PropertyAccessExpression): (Node & { /** `a.b.fn`, whatever local name it was reached by */ called: string }) | null {
    const parts: string[] = [];
    let at: ts.Expression = e;
    for (let hops = 0; hops < 12; hops++) {
      at = unwrap(at);
      if (ts.isPropertyAccessExpression(at)) {
        parts.unshift(at.name.text);
        at = at.expression;
      } else if (ts.isIdentifier(at) && at.text !== "internal" && at.text !== "api") {
        const named: ts.Node | undefined = src.defs.get(at.text) ?? localConst(at);
        if (!named || !ts.isExpression(named)) return null;
        at = named;
      } else break;
    }
    if (!ts.isIdentifier(at) || (at.text !== "internal" && at.text !== "api") || parts.length < 2) return null;
    const file = `${join(ROOT, ...parts.slice(0, -1))}.ts`;
    const hit = existsSync(file) ? this.lookup(file, parts.at(-1)!) : null;
    return hit && { ...hit, called: parts.join(".") };
  }

  /** The path of names from a function to where it asks, or null when it never does. */
  asks(start: Node): string[] | null {
    const seen = new Set<ts.Node>([start.node]);
    let frontier: { at: Node; path: string[] }[] = [{ at: start, path: [] }];
    while (frontier.length) {
      const next: typeof frontier = [];
      for (const { at, path } of frontier) {
        let found: string[] | null = null;
        const follow = (to: Node | null, name: string) => {
          if (!to || seen.has(to.node)) return;
          seen.add(to.node);
          next.push({ at: to, path: [...path, name] });
        };
        const walk = (n: ts.Node): void => {
          if (found || ts.isTypeNode(n)) return;
          // Work put off to later runs as nobody: a scheduled function asking proves nothing about this caller.
          if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^run(After|At)$/.test(n.expression.name.text)) return;
          if (ts.isPropertyAccessExpression(n)) {
            if (ASKS.has(n.name.text)) { found = [...path, n.name.text]; return; }
            const ref = this.reference(at.src, n);
            if (ref) return follow(ref, n.getText().replace(/\s+/g, ""));
            const lazy = this.dynamicMember(at.src, n);
            if (lazy) return follow(lazy, n.name.text);
            if (ts.isIdentifier(n.expression)) {
              const ns = at.src.namespaces.get(n.expression.text);
              if (ns) return follow(this.lookup(ns, n.name.text), n.name.text);
            }
            return walk(n.expression);
          }
          if (ts.isPropertyAssignment(n)) return walk(n.initializer);
          if (ts.isIdentifier(n)) {
            if (ASKS.has(n.text)) { found = [...path, n.text]; return; }
            if (WRAPS.has(n.text)) return;
            return follow(this.dynamicBinding(at.src, n) ?? this.lookup(at.src.path, n.text), n.text);
          }
          ts.forEachChild(n, walk);
        };
        walk(at.node);
        if (found) return found;
      }
      frontier = next;
    }
    return null;
  }

  /** The strings an expression can be, as a pattern: a literal, a constant followed to its file, a template whose holes match anything. */
  private pathPattern(src: Source, e: ts.Expression, hops = 0): string | null {
    e = unwrap(e);
    const quote = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (ts.isStringLiteralLike(e)) return quote(e.text);
    if (ts.isTemplateExpression(e)) return quote(e.head.text) + e.templateSpans.map((s) => `[^ ]+${quote(s.literal.text)}`).join("");
    if (ts.isIdentifier(e) && hops < 5) {
      const local = localConst(e);
      if (local) return this.pathPattern(src, local, hops + 1);
      const at = this.lookup(src.path, e.text);
      if (at && ts.isExpression(at.node)) return this.pathPattern(at.src, at.node, hops + 1);
    }
    return null;
  }

  /** Whether a name is a parameter of a function around it. */
  private isParameter(id: ts.Identifier): boolean {
    for (let up: ts.Node | undefined = id.parent; up; up = up.parent) {
      if (ts.isFunctionLike(up) && up.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === id.text)) return true;
    }
    return false;
  }

  /** The handler itself, also behind a helper that loads it by name: `artifactHandler("publish")` is that export of the file the helper imports. */
  private handlerOf(src: Source, handler: ts.Node): Node {
    if (ts.isCallExpression(handler) && ts.isIdentifier(handler.expression) && handler.arguments[0] && ts.isStringLiteralLike(handler.arguments[0])) {
      const helper = src.defs.get(handler.expression.text);
      const spec = helper && /import\("([^"]+)"\)\)\[/.exec(helper.getText())?.[1];
      const file = spec ? this.tree.resolveImport(src.path, spec) : null;
      const at = file ? this.lookup(file, handler.arguments[0].text) : null;
      if (at) return at;
    }
    return { src, node: handler };
  }

  /** Every place a file registers a route: the path pattern (or the source of the path when it is computed) and the handler. */
  routeSites(file: string): RouteSite[] {
    const src = this.tree.load(join(ROOT, file));
    const out: RouteSite[] = [];
    if (!src) return out;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : "";
        let path: ts.Expression | undefined;
        let handler: ts.Node | undefined;
        let method = "";
        if (callee === "route" && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
          for (const p of n.arguments[0].properties) {
            const name = p.name && ts.isIdentifier(p.name) ? p.name.text : "";
            const value = ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined;
            if (name === "path" || name === "pathPrefix") path = value;
            if (name === "handler") handler = value;
            if (name === "method" && value && ts.isStringLiteralLike(value)) method = value.text;
          }
        } else if (/^(registerCliRoute|cliRoute|artifactPost)$/.test(callee)) {
          const at = callee === "registerCliRoute" ? 1 : 0;
          path = n.arguments[at];
          handler = n.arguments[at + 1];
        }
        // A wrapper's own registration, of the path its caller names: the callers are read instead.
        const wrapped = path && ts.isIdentifier(path) && this.isParameter(path);
        const loops: Node[] = [];
        for (let up: ts.Node | undefined = n.parent; up; up = up.parent) if (ts.isForOfStatement(up)) loops.push({ src, node: up.expression });
        if (path && handler && !wrapped) out.push({ file, method, path: path.getText(), pattern: this.pathPattern(src, path), at: this.handlerOf(src, handler), loops });
      }
      ts.forEachChild(n, visit);
    };
    visit(src.sf);
    return out;
  }

  /**
   * What a route runs, through its helpers but not through the functions it runs: the internal functions that do not
   * ask who is calling themselves, and whether it runs any public one. A public function needs no name here: it stands
   * on the other list.
   */
  private runs(site: RouteSite): { unasked: string[]; publicOnes: boolean } {
    const unasked = new Set<string>();
    let publicOnes = false;
    const seen = new Set<ts.Node>([site.at.node]);
    const queue: Node[] = [site.at, ...site.loops];
    while (queue.length) {
      const at = queue.pop()!;
      const add = (to: Node | null) => {
        if (!to || seen.has(to.node)) return;
        seen.add(to.node);
        queue.push(to);
      };
      const walk = (n: ts.Node): void => {
        if (ts.isTypeNode(n)) return;
        if (ts.isPropertyAccessExpression(n)) {
          const ref = this.reference(at.src, n);
          if (ref) {
            if (/^\(*api\b/.test(n.getText())) publicOnes = true;
            else if (!this.asks(ref)) unasked.add(ref.called);
            return;
          }
          const lazy = this.dynamicMember(at.src, n);
          if (lazy) return add(lazy);
          return walk(n.expression);
        }
        if (ts.isPropertyAssignment(n)) return walk(n.initializer);
        if (ts.isIdentifier(n)) {
          // `api.tasks[verb]`: which one is not known, but it is a public one.
          if (n.text === "api") publicOnes = true;
          const local = localConst(n);
          return add(local ? { src: at.src, node: local } : this.dynamicBinding(at.src, n) ?? this.lookup(at.src.path, n.text));
        }
        ts.forEachChild(n, walk);
      };
      walk(at.node);
    }
    return { unasked: [...unasked].sort(), publicOnes };
  }

  /**
   * The routes that have to prove their caller by themselves, as `<file> <path as written>` with the internal functions
   * they run: every one that runs an internal function which does not ask, and every one that neither asks nor hands
   * over to a public function. The rate limiter is not a thing to protect, so it is left out.
   */
  openRoutes(files: string[]): Record<string, string[]> {
    const out: Record<string, Set<string>> = {};
    for (const site of files.flatMap((f) => this.routeSites(f))) {
      // A preflight answers with headers alone.
      if (site.method === "OPTIONS") continue;
      const { unasked, publicOnes } = this.runs(site);
      const own = unasked.filter((f) => !f.startsWith("ipRateLimit."));
      if (!own.length && (publicOnes || this.asks(site.at))) continue;
      const set = (out[`${site.file} ${site.path}`] ??= new Set());
      for (const f of own) set.add(f);
    }
    return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, [...v].sort()]));
  }

  /** Where a public function is defined, or null when the source does not show it. */
  find(f: { file: string; name: string }): Node | null {
    return this.lookup(join(ROOT, f.file), f.name);
  }

  /** The public functions that never ask, by id. One whose source cannot be found counts as open. */
  open(functions: PublicFunction[]): string[] {
    return functions.filter((f) => {
      const at = this.find(f);
      return !at || !this.asks(at);
    }).map(idOf);
  }
}
