// A GitHub Actions workflow (a repo's .github/workflows/ci.yml) read as data: its `${{ }}` expressions, `if:`
// conditions, matrices, `on:` filters and job graph, the way GitHub evaluates them. Two readers share it:
// scripts/ci/local.ts (CI's checks on a laptop, standing in for a pull request) and `cast ci run` (codecast's own
// runner, which plans a commit's jobs for its push or pull_request event, or runs a workflow_dispatch workflow such as
// a CLI release with its inputs, on a CI host). Pure: the
// caller parses the YAML (Bun.YAML) and passes the object in.

export type Workflow = { on?: unknown; env?: Record<string, unknown>; jobs: Record<string, WorkflowJob>; [k: string]: unknown };
export type WorkflowStep = {
  name?: string;
  id?: string;
  if?: unknown;
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, unknown>;
  shell?: string;
  "working-directory"?: string;
  "continue-on-error"?: unknown;
  "timeout-minutes"?: unknown;
};
export type WorkflowJob = {
  name?: string;
  needs?: string | string[];
  if?: unknown;
  "runs-on"?: unknown;
  "timeout-minutes"?: unknown;
  "continue-on-error"?: unknown;
  strategy?: { matrix?: unknown; "fail-fast"?: unknown; "max-parallel"?: unknown };
  outputs?: Record<string, unknown>;
  env?: Record<string, unknown>;
  services?: Record<string, unknown>;
  defaults?: { run?: { shell?: string; "working-directory"?: string } };
  steps?: WorkflowStep[];
  uses?: string;
};

export type Matrix = Record<string, unknown>;
/** The contexts an expression reads: github, env, matrix, needs, steps, secrets, inputs, job, runner, vars. */
export type ExprContext = Record<string, unknown> & {
  /** The job's status functions: success(), failure(), cancelled(). Absent means everything before succeeded. */
  status?: { failed: boolean; cancelled: boolean };
};

/** An expression this reader cannot evaluate (hashFiles, an unknown function, a syntax it does not parse). */
export class ExprError extends Error {}

// ── expressions ─────────────────────────────────────────────────────────────

type Tok = { t: "num" | "str" | "id" | "op" | "punc"; v: string };

function tokenize(src: string): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let s = "";
      i++;
      for (;;) {
        if (i >= src.length) throw new ExprError(`unterminated string in: ${src}`);
        if (src[i] === "'") {
          if (src[i + 1] === "'") { s += "'"; i += 2; continue; }
          i++;
          break;
        }
        s += src[i++];
      }
      out.push({ t: "str", v: s });
      continue;
    }
    const two = src.slice(i, i + 2);
    if (["==", "!=", "<=", ">=", "&&", "||"].includes(two)) { out.push({ t: "op", v: two }); i += 2; continue; }
    if ("<>!".includes(c)) { out.push({ t: "op", v: c }); i++; continue; }
    if ("()[].,*".includes(c)) { out.push({ t: "punc", v: c }); i++; continue; }
    const num = /^(0x[0-9a-fA-F]+|-?\d+(\.\d+)?([eE][+-]?\d+)?)/.exec(src.slice(i));
    if (num && (c === "-" || /\d/.test(c))) { out.push({ t: "num", v: num[0] }); i += num[0].length; continue; }
    const id = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(src.slice(i));
    if (id) { out.push({ t: "id", v: id[0] }); i += id[0].length; continue; }
    throw new ExprError(`unexpected "${c}" in: ${src}`);
  }
  return out;
}

type Node =
  | { k: "lit"; v: unknown }
  | { k: "ctx"; name: string }
  | { k: "prop"; of: Node; key: Node | "*" }
  | { k: "not"; of: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "call"; fn: string; args: Node[] };

function parse(src: string): Node {
  const toks = tokenize(src);
  let p = 0;
  const peek = () => toks[p];
  const take = (v?: string) => {
    const t = toks[p];
    if (!t || (v !== undefined && t.v !== v)) throw new ExprError(`expected ${v ?? "a value"} in: ${src}`);
    p++;
    return t;
  };
  const binary = (next: () => Node, ops: string[]) => (): Node => {
    let a = next();
    while (peek()?.t === "op" && ops.includes(peek()!.v)) {
      const op = take().v;
      a = { k: "bin", op, a, b: next() };
    }
    return a;
  };
  const primary = (): Node => {
    const t = take();
    let node: Node;
    if (t.t === "num") node = { k: "lit", v: Number(t.v) };
    else if (t.t === "str") node = { k: "lit", v: t.v };
    else if (t.v === "(") { node = or(); take(")"); }
    else if (t.t === "id") {
      if (t.v === "true" || t.v === "false") node = { k: "lit", v: t.v === "true" };
      else if (t.v === "null") node = { k: "lit", v: null };
      else if (peek()?.v === "(") {
        take("(");
        const args: Node[] = [];
        if (peek()?.v !== ")") { args.push(or()); while (peek()?.v === ",") { take(","); args.push(or()); } }
        take(")");
        node = { k: "call", fn: t.v.toLowerCase(), args };
      } else node = { k: "ctx", name: t.v };
    } else throw new ExprError(`unexpected "${t.v}" in: ${src}`);
    for (;;) {
      if (peek()?.v === ".") {
        take(".");
        const key = take();
        node = key.v === "*" ? { k: "prop", of: node, key: "*" } : { k: "prop", of: node, key: { k: "lit", v: key.v } };
      } else if (peek()?.v === "[") {
        take("[");
        if (peek()?.v === "*") { take("*"); take("]"); node = { k: "prop", of: node, key: "*" }; }
        else { const key = or(); take("]"); node = { k: "prop", of: node, key }; }
      } else return node;
    }
  };
  const unary = (): Node => (peek()?.v === "!" && peek()?.t === "op" ? (take(), { k: "not", of: unary() }) : primary());
  const cmp = binary(unary, ["<", ">", "<=", ">="]);
  const eq = binary(cmp, ["==", "!="]);
  const and = binary(eq, ["&&"]);
  const or = binary(and, ["||"]);
  const node = or();
  if (p !== toks.length) throw new ExprError(`unexpected "${toks[p]!.v}" in: ${src}`);
  return node;
}

/** GitHub's truthiness: false, 0, -0, "", null and NaN are falsy; everything else (objects, arrays) is truthy. */
export const truthy = (v: unknown) => !(v === false || v === 0 || v === "" || v === null || v === undefined || Number.isNaN(v));

function toNumber(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number") return v;
  if (typeof v === "string") return v.trim() === "" ? 0 : Number(v);
  return NaN;
}

/** GitHub's loose comparison: strings case-insensitively, mixed types as numbers, objects by identity. */
function looseEq(a: unknown, b: unknown): boolean {
  if (a === undefined) a = null;
  if (b === undefined) b = null;
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b && (typeof a !== "object" || a === null)) return a === b;
  if ((typeof a === "object" && a !== null) || (typeof b === "object" && b !== null)) return a === b;
  return toNumber(a) === toNumber(b);
}

/** A value as GitHub turns it into a string inside `${{ }}` text. */
export function exprString(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  return JSON.stringify(v, null, 2);
}

const STATUS_FNS = new Set(["success", "failure", "always", "cancelled"]);

function evalNode(n: Node, ctx: ExprContext): unknown {
  switch (n.k) {
    case "lit":
      return n.v;
    case "ctx": {
      if (!(n.name in ctx)) throw new ExprError(`no context named ${n.name}`);
      return ctx[n.name];
    }
    case "prop": {
      const of = evalNode(n.of, ctx);
      if (n.key === "*") return Array.isArray(of) ? of : of && typeof of === "object" ? Object.values(of) : [];
      const key = evalNode(n.key, ctx);
      if (Array.isArray(of) && of.length && n.of.k === "prop" && n.of.key === "*") return of.map((x) => (x && typeof x === "object" ? (x as any)[String(key)] : undefined));
      if (of === null || typeof of !== "object") return null;
      // Context properties are case-insensitive on GitHub.
      const obj = of as Record<string, unknown>;
      const k = String(key);
      if (k in obj) return obj[k] ?? null;
      const hit = Object.keys(obj).find((x) => x.toLowerCase() === k.toLowerCase());
      return hit === undefined ? null : (obj[hit] ?? null);
    }
    case "not":
      return !truthy(evalNode(n.of, ctx));
    case "bin": {
      if (n.op === "&&") { const a = evalNode(n.a, ctx); return truthy(a) ? evalNode(n.b, ctx) : a; }
      if (n.op === "||") { const a = evalNode(n.a, ctx); return truthy(a) ? a : evalNode(n.b, ctx); }
      const a = evalNode(n.a, ctx);
      const b = evalNode(n.b, ctx);
      if (n.op === "==") return looseEq(a, b);
      if (n.op === "!=") return !looseEq(a, b);
      const [x, y] = typeof a === "string" && typeof b === "string" ? [a.toLowerCase(), b.toLowerCase()] : [toNumber(a), toNumber(b)];
      return n.op === "<" ? x < y : n.op === ">" ? x > y : n.op === "<=" ? x <= y : x >= y;
    }
    case "call": {
      const args = () => n.args.map((a) => evalNode(a, ctx));
      const st = ctx.status ?? { failed: false, cancelled: false };
      switch (n.fn) {
        case "success": return !st.failed && !st.cancelled;
        case "failure": return st.failed;
        case "always": return true;
        case "cancelled": return st.cancelled;
        case "contains": {
          const [hay, needle] = args();
          if (Array.isArray(hay)) return hay.some((x) => looseEq(x, needle));
          return exprString(hay).toLowerCase().includes(exprString(needle).toLowerCase());
        }
        case "startswith": { const [s, p] = args(); return exprString(s).toLowerCase().startsWith(exprString(p).toLowerCase()); }
        case "endswith": { const [s, p] = args(); return exprString(s).toLowerCase().endsWith(exprString(p).toLowerCase()); }
        case "format": {
          const [fmt, ...rest] = args();
          return exprString(fmt).replace(/\{\{|\}\}|\{(\d+)\}/g, (m, i) => (m === "{{" ? "{" : m === "}}" ? "}" : exprString(rest[Number(i)])));
        }
        case "join": { const [arr, sep] = args(); return Array.isArray(arr) ? arr.map(exprString).join(sep === undefined ? "," : exprString(sep)) : exprString(arr); }
        case "tojson": return JSON.stringify(args()[0] ?? null, null, 2);
        case "fromjson": {
          const text = exprString(args()[0]);
          try { return JSON.parse(text); } catch { throw new ExprError(`fromJSON of text that is not JSON: ${JSON.stringify(text)}`); }
        }
        default:
          throw new ExprError(`${n.fn}() is not something this reader evaluates`);
      }
    }
  }
}

function usesStatusFn(n: Node): boolean {
  if (n.k === "call") return STATUS_FNS.has(n.fn) || n.args.some(usesStatusFn);
  if (n.k === "bin") return usesStatusFn(n.a) || usesStatusFn(n.b);
  if (n.k === "not") return usesStatusFn(n.of);
  if (n.k === "prop") return usesStatusFn(n.of) || (n.key !== "*" && usesStatusFn(n.key));
  return false;
}

const stripBraces = (s: string) => s.trim().replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");

/** One expression's value (`${{ }}` around it optional). */
export function evaluate(expr: string, ctx: ExprContext): unknown {
  return evalNode(parse(stripBraces(expr)), ctx);
}

/**
 * Whether an `if:` holds. As on GitHub, a condition without a status function means `success() && (<cond>)`, and an
 * absent one means `success()`. A bare boolean (YAML `if: false`) is itself.
 */
export function condition(cond: unknown, ctx: ExprContext): boolean {
  if (cond === undefined || cond === null || cond === "") return evaluate("success()", ctx) as boolean;
  if (typeof cond === "boolean" || typeof cond === "number") return truthy(cond);
  const node = parse(stripBraces(String(cond)));
  if (!usesStatusFn(node)) return (evaluate("success()", ctx) as boolean) && truthy(evalNode(node, ctx));
  return truthy(evalNode(node, ctx));
}

/** Text with every `${{ }}` replaced by its value, as GitHub fills a `run:`, an env value or a name. */
export function interpolate(text: string, ctx: ExprContext): string {
  return text.replace(/\$\{\{([\s\S]*?)\}\}/g, (_m, inner: string) => exprString(evaluate(inner, ctx)));
}

/** A value that may hold expressions: a string is interpolated, and a whole `${{ x }}` keeps x's type. */
export function resolveValue(v: unknown, ctx: ExprContext): unknown {
  if (typeof v !== "string") return v;
  const whole = /^\s*\$\{\{([\s\S]*?)\}\}\s*$/.exec(v);
  if (whole && !whole[1]!.includes("}}")) return evaluate(whole[1]!, ctx);
  return interpolate(v, ctx);
}

// ── matrices ────────────────────────────────────────────────────────────────

const subset = (row: Matrix, part: Matrix) => Object.entries(part).every(([k, v]) => looseEq(row[k], v) || JSON.stringify(row[k]) === JSON.stringify(v));

/**
 * A job's matrix entries, one per runner GitHub starts for it ([{}] without a matrix): the product of its lists, less
 * `exclude`, then `include` rows merged into the entries they extend (or added on their own), in GitHub's order.
 */
export function expandMatrix(matrix: unknown, ctx: ExprContext = {}): Matrix[] {
  if (matrix === undefined || matrix === null) return [{}];
  const whole = resolveValue(matrix, ctx) as Record<string, unknown>;
  if (!whole || typeof whole !== "object") throw new ExprError(`a matrix must be a mapping, got ${JSON.stringify(whole)}`);
  // Any one key, include or exclude may itself be an expression (a list picked by event, say).
  const m: Record<string, unknown> = Object.fromEntries(Object.entries(whole).map(([k, v]) => [k, resolveValue(v, ctx)]));
  const include = (m.include as Matrix[] | undefined) ?? [];
  const exclude = (m.exclude as Matrix[] | undefined) ?? [];
  const keys = Object.keys(m).filter((k) => k !== "include" && k !== "exclude");
  for (const k of [...keys, "include", "exclude"]) {
    if (m[k] !== undefined && !Array.isArray(m[k])) throw new ExprError(`matrix ${k} must be a list, got ${JSON.stringify(m[k])}`);
  }
  let rows: Matrix[] = keys.length
    ? keys.reduce<Matrix[]>((acc, k) => acc.flatMap((row) => (m[k] as unknown[]).map((v) => ({ ...row, [k]: v }))), [{}])
    : [];
  rows = rows.filter((row) => !exclude.some((ex) => subset(row, ex)));
  const base = rows.map((r) => ({ ...r }));
  for (const inc of include) {
    let merged = false;
    const original = Object.fromEntries(Object.entries(inc).filter(([k]) => keys.includes(k)));
    rows.slice(0, base.length).forEach((row, i) => {
      // An include row extends each original entry it does not overwrite; added rows are never extended.
      if (keys.length && subset(base[i]!, original)) {
        const overwrites = Object.entries(inc).some(([k, v]) => keys.includes(k) && !looseEq(base[i]![k], v));
        if (!overwrites) { Object.assign(row, inc); merged = true; }
      }
    });
    if (!merged) rows.push({ ...inc });
  }
  return rows.length ? rows : [{}];
}

// ── the workflow's trigger ──────────────────────────────────────────────────

/** A GitHub filter glob (`**`, `*`, `?`, `[...]`) as a regex over a path or a branch name. */
export function globRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") { i++; if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*"; }
      else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") { const end = glob.indexOf("]", i); re += glob.slice(i, end + 1); i = end; }
    else re += c.replace(/[.+^${}()|\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Whether names pass an include list with `!` negations (GitHub's order: the last matching pattern decides). */
function filterPasses(patterns: string[], name: string): boolean {
  let pass = false;
  for (const p of patterns) {
    if (p.startsWith("!")) { if (globRegex(p.slice(1)).test(name)) pass = false; }
    else if (globRegex(p).test(name)) pass = true;
  }
  return pass;
}

export type WorkflowEvent = "push" | "pull_request" | "workflow_dispatch";

/**
 * A workflow_dispatch run's `inputs` context, as GitHub builds it from on.workflow_dispatch.inputs: each given value,
 * else the input's default; a boolean input is a boolean, a choice must be one of its options, and a required input
 * with no value or a name the workflow does not declare is refused (GitHub refuses the dispatch).
 */
export function dispatchInputs(workflow: Workflow, given: Record<string, string>): { inputs: Record<string, string | boolean> } | { problem: string } {
  const f = eventFilter(workflow, "workflow_dispatch");
  if (!f) return { problem: "the workflow has no on.workflow_dispatch" };
  const declared = (f.inputs ?? {}) as Record<string, { type?: string; default?: unknown; required?: unknown; options?: unknown[] }>;
  const unknown = Object.keys(given).filter((k) => !(k in declared));
  if (unknown.length) return { problem: `the workflow declares no input ${unknown.join(", ")}` };
  const inputs: Record<string, string | boolean> = {};
  for (const [name, d] of Object.entries(declared)) {
    const raw = name in given ? given[name]! : d?.default === undefined ? undefined : String(d.default);
    if (raw === undefined && d?.required === true) return { problem: `input ${name} is required` };
    const value = raw ?? "";
    if (d?.type === "boolean") {
      if (!["true", "false", ""].includes(value)) return { problem: `input ${name} is a boolean, not "${value}"` };
      inputs[name] = value === "true";
    } else {
      if (d?.type === "choice" && Array.isArray(d.options) && value !== "" && !d.options.map(String).includes(value)) return { problem: `input ${name} must be one of ${d.options.join(", ")}` };
      inputs[name] = value;
    }
  }
  return { inputs };
}

/** The `on:` block for one event: null when the workflow does not run on it. */
export function eventFilter(workflow: Workflow, event: WorkflowEvent): Record<string, unknown> | null {
  const on = workflow.on ?? (workflow as any)[true as any];
  if (typeof on === "string") return on === event ? {} : null;
  if (Array.isArray(on)) return on.includes(event) ? {} : null;
  if (on && typeof on === "object" && event in on) return ((on as any)[event] ?? {}) as Record<string, unknown>;
  return null;
}

/**
 * Whether the workflow runs for this event: `branches` (the pushed branch, or a pull request's base) and `paths` /
 * `paths-ignore` over the changed files. `changed` null means unknown (a first push): GitHub runs the workflow.
 */
export function workflowTriggers(workflow: Workflow, event: WorkflowEvent, o: { branch: string; changed: string[] | null }): { runs: boolean; why: string } {
  const f = eventFilter(workflow, event);
  if (!f) return { runs: false, why: `the workflow has no on.${event}` };
  const list = (k: string) => (Array.isArray(f[k]) ? (f[k] as unknown[]).map(String) : null);
  const branches = list("branches");
  if (branches && !filterPasses(branches, o.branch)) return { runs: false, why: `${o.branch} is not in on.${event}.branches` };
  const ignoreBranches = list("branches-ignore");
  if (ignoreBranches && ignoreBranches.some((p) => globRegex(p).test(o.branch))) return { runs: false, why: `${o.branch} is in on.${event}.branches-ignore` };
  if (o.changed) {
    const paths = list("paths");
    if (paths && !o.changed.some((file) => filterPasses(paths, file))) return { runs: false, why: `no changed file matches on.${event}.paths` };
    const ignore = list("paths-ignore");
    if (ignore && o.changed.every((file) => ignore.some((p) => globRegex(p).test(file)))) return { runs: false, why: `every changed file matches on.${event}.paths-ignore` };
  }
  return { runs: true, why: "" };
}

// ── jobs ────────────────────────────────────────────────────────────────────

export const needsOf = (job: WorkflowJob): string[] => (job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs.map(String) : [String(job.needs)]);

/** The jobs in an order where each comes after everything it needs; a cycle or an unknown need throws. */
export function jobOrder(workflow: Workflow): string[] {
  const out: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (id: string, from?: string) => {
    if (!workflow.jobs[id]) throw new ExprError(`${from ?? "?"} needs ${id}, which ci.yml does not define`);
    const s = state.get(id);
    if (s === "done") return;
    if (s === "visiting") throw new ExprError(`ci.yml's needs form a cycle through ${id}`);
    state.set(id, "visiting");
    for (const n of needsOf(workflow.jobs[id]!)) visit(n, id);
    state.set(id, "done");
    out.push(id);
  };
  for (const id of Object.keys(workflow.jobs)) visit(id);
  return out;
}

export type JobOs = "linux" | "darwin" | "windows";
const RUNNER_OS: Array<[RegExp, JobOs]> = [[/^(ubuntu|linux)/i, "linux"], [/^macos/i, "darwin"], [/^windows/i, "windows"]];

/** The OS family a job's `runs-on` names, or null for a label this reader does not know (self-hosted, a group). */
export function runnerOs(runsOn: unknown): JobOs | null {
  const labels = Array.isArray(runsOn) ? runsOn.map(String) : [String(runsOn ?? "")];
  for (const l of labels) for (const [re, os] of RUNNER_OS) if (re.test(l)) return os;
  return null;
}

/** GitHub's name for one matrix runner of a job: its `name:` filled in, else `<id> (<values>)`. */
export function jobDisplayName(id: string, job: WorkflowJob, matrix: Matrix, ctx: ExprContext): string {
  if (job.name !== undefined) return interpolate(String(job.name), { ...ctx, matrix });
  const vals = Object.values(matrix);
  if (!vals.length || !job.strategy?.matrix) return id;
  const flat = (v: unknown): string => (v && typeof v === "object" ? Object.values(v).map(flat).join(", ") : exprString(v));
  return `${id} (${vals.map(flat).join(", ")})`;
}

/** What one job's runs ended as, for `needs.<job>`: GitHub folds a matrix into one result. */
export type JobResult = "success" | "failure" | "cancelled" | "skipped";
export type NeedsState = Record<string, { result: JobResult; outputs: Record<string, string> }>;

/** A matrix job's result from its runners': any failure fails it, all skipped skips it. */
export function foldResults(results: JobResult[]): JobResult {
  if (results.some((r) => r === "failure")) return "failure";
  if (results.some((r) => r === "cancelled")) return "cancelled";
  if (results.length && results.every((r) => r === "skipped")) return "skipped";
  return "success";
}

/** The `needs` context a job sees: only its direct needs, as GitHub gives it. */
export function needsContext(job: WorkflowJob, state: NeedsState): Record<string, unknown> {
  return Object.fromEntries(needsOf(job).map((n) => [n, state[n] ?? { result: "skipped", outputs: {} }]));
}

/**
 * Whether a job starts, given what its needs ended as. As on GitHub, success() at job level means every job it needs,
 * directly or through others, succeeded; so a job whose need was skipped is skipped unless its `if:` asks otherwise.
 */
export function jobStarts(workflow: Workflow, id: string, state: NeedsState, ctx: ExprContext): boolean {
  const ancestors = new Set<string>();
  const walk = (j: string) => { for (const n of needsOf(workflow.jobs[j]!)) if (!ancestors.has(n)) { ancestors.add(n); walk(n); } };
  walk(id);
  const results = [...ancestors].map((n) => state[n]?.result ?? "skipped");
  const status = { failed: results.some((r) => r === "failure"), cancelled: results.some((r) => r === "cancelled") };
  // A skipped ancestor fails success() without being a failure().
  const skipped = results.some((r) => r === "skipped");
  const job = workflow.jobs[id]!;
  const c: ExprContext = { ...ctx, needs: needsContext(job, state), status };
  if (job.if === undefined || job.if === null || job.if === "") return !status.failed && !status.cancelled && !skipped;
  if (typeof job.if === "boolean") return job.if && !status.failed && !skipped;
  const node = parse(stripBraces(String(job.if)));
  if (!usesStatusFn(node)) return !status.failed && !status.cancelled && !skipped && truthy(evalNode(node, c));
  return truthy(evalNode(node, { ...c, status: { failed: status.failed, cancelled: status.cancelled } }));
}

/** The contexts GitHub gives every expression of a run, before job state: github, env, vars, inputs, runner. */
export type RunFacts = {
  event: WorkflowEvent;
  repository: string;
  sha: string;
  /** The pushed branch, or a pull request's base branch. */
  branch: string;
  /** A push's previous head, when there is one. */
  before?: string;
  /** A pull request's base and head commits. */
  pullRequest?: { baseSha: string; headSha: string; baseRef: string; headRef: string; number?: number };
  runId?: string;
  runAttempt?: number;
  os?: JobOs;
  /** Repository variables (`vars.X`); GitHub reads an unset one as "". */
  vars?: Record<string, string>;
  /** A workflow_dispatch run's inputs (dispatchInputs). */
  inputs?: Record<string, string | boolean>;
};

export function githubContext(f: RunFacts): Record<string, unknown> {
  const ref = f.event === "pull_request" ? `refs/pull/${f.pullRequest?.number ?? 0}/merge` : `refs/heads/${f.branch}`;
  const event =
    f.event === "pull_request"
      ? { pull_request: { number: f.pullRequest?.number ?? null, base: { sha: f.pullRequest?.baseSha, ref: f.pullRequest?.baseRef ?? f.branch }, head: { sha: f.pullRequest?.headSha ?? f.sha, ref: f.pullRequest?.headRef ?? "" }, title: "", body: "" } }
      : f.event === "workflow_dispatch"
        ? { inputs: f.inputs ?? {}, ref }
        : { before: f.before ?? "0000000000000000000000000000000000000000", after: f.sha, ref };
  return {
    event_name: f.event,
    event,
    repository: f.repository,
    repository_owner: f.repository.split("/")[0],
    sha: f.sha,
    ref,
    ref_name: f.event === "pull_request" ? `${f.pullRequest?.number ?? 0}/merge` : f.branch,
    head_ref: f.event === "pull_request" ? (f.pullRequest?.headRef ?? "") : "",
    base_ref: f.event === "pull_request" ? (f.pullRequest?.baseRef ?? f.branch) : "",
    run_id: f.runId ?? "",
    run_number: "1",
    run_attempt: String(f.runAttempt ?? 1),
    workflow: "",
    actor: "codecast-ci",
    server_url: "https://github.com",
  };
}

/** The contexts a job-level expression sees before any of its steps run. */
export function baseContext(workflow: Workflow, f: RunFacts, extra: Partial<ExprContext> = {}): ExprContext {
  const os = f.os ?? "linux";
  return {
    github: githubContext(f),
    env: {},
    vars: { ...(f.vars ?? {}) },
    inputs: { ...(f.inputs ?? {}) },
    secrets: {},
    matrix: {},
    needs: {},
    steps: {},
    strategy: {},
    job: {},
    runner: { os: os === "darwin" ? "macOS" : os === "windows" ? "Windows" : "Linux", arch: "X64", temp: "", tool_cache: "" },
    ...extra,
  };
}

/** One runner of a job as a static plan sees it: which job, which matrix entry, its GitHub name and its OS. */
export type PlannedRun = { job: string; matrix: Matrix; name: string; os: JobOs | null; counts: boolean };
export type JobPlan = { job: string; starts: boolean; runs: PlannedRun[]; why?: string };

/**
 * Every job's runners for a run, in dependency order, with what each job's needs end as given by `resolve`: the
 * outputs a job leaves (code_paths' flags, computed by running it or by the caller standing in for it) and its result.
 * A static plan takes every started job as a success unless `resolve` says otherwise. `continue-on-error` that is
 * true marks a runner as not counting (its failure does not fail the run), as on GitHub.
 */
export function planWorkflow(
  workflow: Workflow,
  facts: RunFacts,
  resolve: (job: string, runs: PlannedRun[]) => { result?: JobResult; outputs?: Record<string, string> } = () => ({}),
): JobPlan[] {
  const state: NeedsState = {};
  const ctx = baseContext(workflow, facts);
  const plans: JobPlan[] = [];
  for (const id of jobOrder(workflow)) {
    const job = workflow.jobs[id]!;
    if (!jobStarts(workflow, id, state, ctx)) {
      state[id] = { result: "skipped", outputs: {} };
      plans.push({ job: id, starts: false, runs: [], why: job.if !== undefined ? `if: ${String(job.if)}` : "a job it needs did not succeed" });
      continue;
    }
    const jctx: ExprContext = { ...ctx, needs: needsContext(job, state) };
    const runs = expandMatrix(job.strategy?.matrix, jctx).map((matrix) => {
      const mctx = { ...jctx, matrix };
      return {
        job: id,
        matrix,
        name: jobDisplayName(id, job, matrix, mctx),
        os: runnerOs(resolveValue(job["runs-on"], mctx)),
        counts: !truthy(resolveValue(job["continue-on-error"] ?? false, mctx)),
      };
    });
    const r = resolve(id, runs);
    state[id] = { result: r.result ?? "success", outputs: r.outputs ?? {} };
    plans.push({ job: id, starts: true, runs });
  }
  return plans;
}
