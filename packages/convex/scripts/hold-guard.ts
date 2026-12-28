// THE HOLD ON SHARED DATA FOLDERS, checked before a push.
//
// While a machine is kept for its records, the backend passes no deletion and
// no changed file of the shared folders on to any machine, and refuses that
// machine's own token (convex/dataSync.ts, convex/lib/dataSyncHold.ts). Every
// machine asks the live backend, so one push of a tree without the hold passes
// all of it on at once, and nothing brings the files back. Both push paths
// (deploy.sh and the dev watcher, gated-push.ts) therefore run this check.
//
// It reads what is on disk and would be bundled. Ancestry says nothing here: a
// tree that reverted the hold still has it among its ancestors. It must also
// let a later repair of the hold through, so it looks only for what stays:
//   - the table data_sync_held in the schema that schema.ts exports, loaded
//     the way the Convex CLI loads it;
//   - in `commit` and `changes`, the public functions every machine calls, with
//     all they reach: a refusal that depends on a machine's reserved_for being
//     "records";
//   - in `commit`: an insert into data_sync_held.
// dataSync.ts is bundled with the files it imports and the result is read as a
// syntax tree. So a comment is nothing, a helper nobody calls is nothing, and
// helper names, files and sentences are free to change. No backend function is
// run. A rebuild that keeps the hold in a shape this cannot see changes this
// file in the same commit.
//
// As a script: exit 0 when the hold is there, else 1 with the reason on stdout.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

const FUNCTIONS = join(import.meta.dir, "..", "convex");
const TABLE = "data_sync_held";

/** Null when the tree carries the hold, else the sentence that refuses the push. */
export async function holdProblem(functions = FUNCTIONS): Promise<string | null> {
  const missing = [...await schemaGaps(functions), ...await codeGaps(functions)];
  if (!missing.length) return null;
  return `REFUSING to push: this tree does not carry the hold on shared data folders (${missing.join("; ")}). `
    + "An older tree would pass held deletions and changes on to every machine. "
    + "There is no switch to get past this: ask the session with the infra lead role. "
    + "Whoever keeps the hold in another shape changes packages/convex/scripts/hold-guard.ts in the same commit.";
}

const said = (e: unknown): string => {
  const first = e instanceof AggregateError && e.errors.length ? e.errors[0] : e;
  return String((first as Error)?.message ?? first).split("\n")[0]!.slice(0, 200);
};

async function schemaGaps(functions: string): Promise<string[]> {
  try {
    const schema = (await import(pathToFileURL(join(functions, "schema.ts")).href)).default;
    return schema?.tables?.[TABLE] ? [] : [`its schema has no table ${TABLE}`];
  } catch (e) {
    return [`its schema.ts cannot be loaded: ${said(e)}`];
  }
}

async function codeGaps(functions: string): Promise<string[]> {
  let code: string;
  try {
    code = await bundle(join(functions, "dataSync.ts"));
  } catch (e) {
    return [`its dataSync.ts cannot be bundled: ${said(e)}`];
  }
  const program = new Bundle(code);
  const gaps: string[] = [];
  for (const name of ["commit", "changes"]) {
    const entry = program.exported(name);
    if (!entry) { gaps.push(`dataSync.ts exports no ${name}`); continue; }
    const reached = program.reach(entry);
    if (!program.refusesRecordsMachine(reached)) gaps.push(`${name} does not refuse a machine reserved for records`);
    if (name === "commit" && !program.insertsInto(reached, TABLE)) gaps.push(`${name} writes nothing to ${TABLE}`);
  }
  return gaps;
}

/** The module with everything of this repository it imports, unused code dropped. Packages from the registry stay out. */
async function bundle(entry: string): Promise<string> {
  const built = await Bun.build({
    entrypoints: [entry], target: "node", format: "esm",
    plugins: [{
      name: "registry packages stay out",
      setup(build) {
        build.onResolve({ filter: /^[^./]/ }, (a) => (/^@(codecast|platform)\//.test(a.path) ? undefined : { path: a.path, external: true }));
      },
    }],
  });
  if (!built.success) throw new AggregateError(built.logs, "the bundle failed");
  return await built.outputs[0]!.text();
}

/** One bundled file, and what its names lead to. */
class Bundle {
  private checker: ts.TypeChecker;
  private file: ts.SourceFile;
  /** Every `name = value`, and every call of a plain name. */
  private assigned = new Map<string, ts.BinaryExpression[]>();
  private calls = new Map<string, ts.CallExpression[]>();

  constructor(code: string) {
    const file = (this.file = ts.createSourceFile("bundle.js", code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS));
    const program = ts.createProgram(["bundle.js"], { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }, {
      getSourceFile: (name) => (name === "bundle.js" ? file : undefined),
      getDefaultLibFileName: () => "", writeFile: () => {}, getCurrentDirectory: () => "", getCanonicalFileName: (f) => f,
      useCaseSensitiveFileNames: () => true, getNewLine: () => "\n", fileExists: (f) => f === "bundle.js", readFile: () => undefined,
    });
    this.checker = program.getTypeChecker();
    const add = <T>(map: Map<string, T[]>, key: string, value: T) => { const l = map.get(key); if (l) l.push(value); else map.set(key, [value]); };
    const visit = (n: ts.Node): void => {
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) add(this.assigned, n.left.text, n);
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression)) add(this.calls, n.expression.text, n);
      ts.forEachChild(n, visit);
    };
    visit(file);
  }

  private symbol(id: ts.Identifier): ts.Symbol | undefined {
    const p = id.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === id) return undefined;
    if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) && p.name === id) return undefined;
    return ts.isShorthandPropertyAssignment(p) ? this.checker.getShorthandAssignmentValueSymbol(p) : this.checker.getSymbolAtLocation(id);
  }

  /** What a name stands for: its function or class, the values it is given, and for a parameter what the calls among `callers` pass. */
  private meaning(id: ts.Identifier, callers?: Set<ts.Node>): ts.Node[] {
    const symbol = this.symbol(id);
    const out: ts.Node[] = [];
    for (const d of symbol?.declarations ?? []) {
      if (ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d)) { out.push(d); continue; }
      let holder: ts.Node = d;
      while (ts.isBindingElement(holder)) holder = holder.parent.parent;
      if (ts.isVariableDeclaration(holder)) {
        if (holder.initializer) out.push(holder.initializer);
        else if (ts.isForOfStatement(holder.parent.parent)) out.push(holder.parent.parent.expression);
        for (const a of this.assigned.get(id.text) ?? []) if (this.symbol(a.left as ts.Identifier) === symbol) out.push(a.right);
      } else if (callers && ts.isParameter(holder)) {
        const fn = holder.parent;
        const name = ts.isFunctionDeclaration(fn) ? fn.name : ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name) ? fn.parent.name : undefined;
        const at = fn.parameters.indexOf(holder);
        const own = name && this.checker.getSymbolAtLocation(name);
        if (own) for (const c of this.calls.get(name.text) ?? []) if (callers.has(c) && c.arguments[at] && this.symbol(c.expression as ts.Identifier) === own) out.push(c.arguments[at]!);
      }
    }
    return out;
  }

  exported(name: string): ts.Node | undefined {
    const module = this.checker.getSymbolAtLocation(this.file);
    let symbol = module && this.checker.getExportsOfModule(module).find((s) => s.name === name);
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = this.checker.getAliasedSymbol(symbol);
    return symbol?.declarations?.[0];
  }

  /** Every node under `from`, and under whatever its names stand for. A parameter leads only to the calls among
   *  `callers`: a wrapper is shared by functions that have nothing else in common. */
  reach(from: ts.Node, callers?: Set<ts.Node>): Set<ts.Node> {
    const seen = new Set<ts.Node>();
    const queue = [from];
    for (let n = queue.pop(); n; n = queue.pop()) {
      if (seen.has(n)) continue;
      seen.add(n);
      if (ts.isIdentifier(n)) queue.push(...this.meaning(n, callers));
      ts.forEachChild(n, (c) => { queue.push(c); });
    }
    return seen;
  }

  insertsInto(reached: Set<ts.Node>, table: string): boolean {
    for (const n of reached) {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || n.expression.name.text !== "insert" || !n.arguments[0]) continue;
      const first = n.arguments[0];
      const named = ts.isIdentifier(first) ? this.meaning(first) : [first];
      if (named.some((a) => ts.isStringLiteralLike(a) && a.text === table)) return true;
    }
    return false;
  }

  /** Whether a throw depends on a machine's reserved_for being "records". */
  refusesRecordsMachine(reached: Set<ts.Node>): boolean {
    for (const n of reached) if ((ts.isThrowStatement(n) || this.callsAThrower(n)) && conditionsOf(n).some((c) => this.readsRecordsReservation(c, reached))) return true;
    return false;
  }

  /** A call of a function that always throws. */
  private callsAThrower(n: ts.Node): boolean {
    return ts.isCallExpression(n) && ts.isIdentifier(n.expression)
      && this.meaning(n.expression).some((f) => ts.isFunctionLike(f) && "body" in f && !!f.body && ts.isBlock(f.body as ts.Node) && (f.body as ts.Block).statements.some(ts.isThrowStatement));
  }

  private readsRecordsReservation(condition: ts.Node, reached: Set<ts.Node>): boolean {
    let field = false, records = false;
    for (const n of this.reach(condition, reached)) {
      if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === "reserved_for") field = true;
      else if ((ts.isStringLiteralLike(n) || ts.isRegularExpressionLiteral(n)) && /records/i.test(n.text)) records = true;
      if (field && records) return true;
    }
    return false;
  }
}

/** What decides, inside its own function, whether a node is come to: the tests around it, and an `if (…) return` before it. */
function conditionsOf(node: ts.Node): ts.Node[] {
  const out: ts.Node[] = [];
  let statement = node;
  while (!ts.isStatement(statement)) statement = statement.parent;
  if (ts.isBlock(statement.parent) || ts.isSourceFile(statement.parent)) {
    for (const s of statement.parent.statements) {
      if (s === statement) break;
      if (ts.isIfStatement(s) && (ts.isReturnStatement(s.thenStatement) || (ts.isBlock(s.thenStatement) && s.thenStatement.statements.some(ts.isReturnStatement)))) out.push(s.expression);
    }
  }
  for (let n = node; n.parent && !ts.isFunctionLike(n); n = n.parent) {
    const p = n.parent;
    if (ts.isIfStatement(p) && n !== p.expression) out.push(p.expression);
    else if (ts.isConditionalExpression(p) && n !== p.condition) out.push(p.condition);
    else if (ts.isBinaryExpression(p) && n === p.right && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) out.push(p.left);
    else if (ts.isCaseClause(p) && n !== p.expression) out.push(p.expression, p.parent.parent.expression);
  }
  return out;
}

if (import.meta.main) {
  const problem = await holdProblem();
  if (problem) console.log(problem);
  process.exit(problem ? 1 : 0);
}
