// Reading pull requests through the machine's own gh, for repositories the GitHub App does not serve
// (docs/architecture/pull-requests.md S7).
//
// One GraphQL request covers every pull request a person shepherds this way: each is an alias in the same query. The
// query and its variables go to gh on stdin, so nothing sits in a process argument, and gh holds the token: this
// module never reads it, logs it or sends it anywhere. What comes back is reported with GitHub's own words (login,
// id, type, association) and the server decides who may wake a session.
//
// Paging: a pull request's newest 50 comments and newest 20 reviews (30 line comments each) come in the first
// request. When more than that arrived since `since`, up to 3 more pages per pull request are read backwards, and when
// that is still not enough the look says `truncated` and the daemon logs that older words were not read.

import { NOTE_BODY_MAX } from "@codecast/shared/contracts/watchedPr";
import { agentSpawnPath } from "./agentSpawnPath.js";
import { spawn } from "./proc.js";

export type WatchProblem = "signed_out" | "no_access" | "not_found" | "rate_limited";

export type WatchTarget = { id?: string; repository: string; number: number; since: number };

export type ReportNote = {
  kind: "comment" | "line" | "review";
  github_id: number;
  created_at: number;
  edited_at?: number;
  author_login?: string;
  author_id?: string;
  author_type?: string;
  author_association?: string;
  body: string;
  html_url?: string;
  file_path?: string;
  line_number?: number;
  in_reply_to_id?: number;
  /** The review a line comment came with. */
  review_id?: number;
  review_state?: string;
};

export type ReportRead = {
  title: string;
  state: "open" | "closed" | "merged";
  draft?: boolean;
  head_ref?: string;
  base_ref?: string;
  head_sha?: string;
  mergeable?: boolean | null;
  mergeable_state?: string;
  review_decision?: string;
  author_login: string;
  author_id?: string;
  /** The account gh is signed in with. */
  reader_login?: string;
  reader_id?: string;
  created_at: number;
  updated_at: number;
  checks?: Array<{ name: string; status: string; conclusion?: string; url?: string; updated_at: number; external_id?: string }>;
};

export type Look =
  | { ok: true; read: ReportRead; notes: ReportNote[]; truncated: boolean }
  | { ok: false; problem: WatchProblem; retryAt?: number };

/** What running gh gave: its exit code and what it printed. Injected in tests. */
export type GhResult = { code: number; stdout: string; stderr: string };
export type RunGh = (args: string[], stdin: string) => Promise<GhResult>;

export const PAGE = { comments: 50, reviews: 20, lineComments: 30, checks: 40, checksRead: 100, extraPages: 3 } as const;

const RUN_TIMEOUT_MS = 60_000;

// A pull request with long threads is a few megabytes, and an answer cut short does not parse.
const STDOUT_MAX = 64_000_000;

/**
 * Run gh with the query on stdin. Prompts are off and the answer is plain, so a daemon never waits on a person. launchd
 * gives the daemon a bare PATH, so gh is looked for where people install it.
 */
export const runGh: RunGh = (args, stdin) =>
  new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (r: GhResult) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const child = spawn("gh", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PATH: agentSpawnPath(), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1", GH_SPINNER_DISABLED: "1" },
    });
    const timer = setTimeout(() => { child.kill(); finish({ code: 124, stdout, stderr: `${stderr}\ntimed out` }); }, RUN_TIMEOUT_MS);
    child.stdout?.on("data", (d: Buffer) => { if (stdout.length < STDOUT_MAX) stdout += d.toString("utf8"); });
    child.stderr?.on("data", (d: Buffer) => { if (stderr.length < 20_000) stderr += d.toString("utf8"); });
    child.on("error", (e: NodeJS.ErrnoException) => finish({ code: e.code === "ENOENT" ? 127 : 1, stdout, stderr: e.code === "ENOENT" ? "gh: command not found" : String(e.message) }));
    child.on("close", (code: number | null) => finish({ code: code ?? 1, stdout, stderr }));
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  });

// ── the query ────────────────────────────────────────────────────────────────

const AUTHOR = "author { login __typename ... on User { databaseId } ... on Bot { databaseId } }";
const COMMENT_FIELDS = `databaseId createdAt lastEditedAt url body authorAssociation ${AUTHOR}`;
const LINE_FIELDS = `${COMMENT_FIELDS} publishedAt path line originalLine replyTo { databaseId }`;
const REVIEW_FIELDS = `databaseId state submittedAt lastEditedAt url body authorAssociation ${AUTHOR} comments(first: ${PAGE.lineComments}) { pageInfo { hasNextPage } nodes { ${LINE_FIELDS} } }`;

const FIRST_LOOK = `
  title state isDraft merged mergeable mergeStateStatus reviewDecision headRefName baseRefName headRefOid createdAt updatedAt
  ${AUTHOR}
  commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: ${PAGE.checksRead}) { pageInfo { hasNextPage } nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl startedAt completedAt databaseId }
    ... on StatusContext { context state targetUrl createdAt }
  } } } } } }
  comments(last: ${PAGE.comments}) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT_FIELDS} } }
  reviews(last: ${PAGE.reviews}) { pageInfo { hasPreviousPage startCursor } nodes { ${REVIEW_FIELDS} } }`;

const aliasHeader = (n: number) => Array.from({ length: n }, (_, i) => `$o${i}: String!, $r${i}: String!, $n${i}: Int!`).join(", ");

/** One request for many pull requests. The cost is one query's, however many aliases it holds. */
export function lookQuery(targets: WatchTarget[]): { query: string; variables: Record<string, unknown> } {
  const variables: Record<string, unknown> = {};
  targets.forEach((t, i) => {
    const [owner, name] = t.repository.split("/");
    variables[`o${i}`] = owner;
    variables[`r${i}`] = name;
    variables[`n${i}`] = t.number;
  });
  const body = targets.map((_, i) => `p${i}: repository(owner: $o${i}, name: $r${i}) { pullRequest(number: $n${i}) { ${FIRST_LOOK} } }`).join("\n");
  return { query: `query(${aliasHeader(targets.length)}) { rateLimit { remaining resetAt } viewer { login databaseId } ${body} }`, variables };
}

/** The older pages of the same pull requests: only those whose first page did not reach back to `since`. */
export function olderQuery(wants: Array<{ index: number; target: WatchTarget; comments?: string; reviews?: string }>): { query: string; variables: Record<string, unknown> } {
  const variables: Record<string, unknown> = {};
  const body = wants.map((w, k) => {
    const [owner, name] = w.target.repository.split("/");
    variables[`o${k}`] = owner;
    variables[`r${k}`] = name;
    variables[`n${k}`] = w.target.number;
    if (w.comments) variables[`c${k}`] = w.comments;
    if (w.reviews) variables[`v${k}`] = w.reviews;
    const comments = w.comments ? `comments(last: ${PAGE.comments}, before: $c${k}) { pageInfo { hasPreviousPage startCursor } nodes { ${COMMENT_FIELDS} } }` : "";
    const reviews = w.reviews ? `reviews(last: ${PAGE.reviews}, before: $v${k}) { pageInfo { hasPreviousPage startCursor } nodes { ${REVIEW_FIELDS} } }` : "";
    return `p${k}: repository(owner: $o${k}, name: $r${k}) { pullRequest(number: $n${k}) { ${comments} ${reviews} } }`;
  }).join("\n");
  const header = wants.map((w, k) => `$o${k}: String!, $r${k}: String!, $n${k}: Int!${w.comments ? `, $c${k}: String!` : ""}${w.reviews ? `, $v${k}: String!` : ""}`).join(", ");
  return { query: `query(${header}) { rateLimit { remaining resetAt } ${body} }`, variables };
}

// ── what gh says when it cannot ──────────────────────────────────────────────

/** Sort a failure into what the person can do about it. Null when it is not one of the four (a blip: try again). */
export function classifyFailure(result: GhResult, errors?: Array<{ type?: string; message?: string }>): WatchProblem | null {
  const text = `${result.stderr}\n${(errors ?? []).map((e) => `${e.type ?? ""} ${e.message ?? ""}`).join("\n")}`.toLowerCase();
  if (/rate limit|rate_limited|abuse detection|retry-after/.test(text)) return "rate_limited";
  if (result.code === 127 || /gh auth login|not logged in|authentication required|bad credentials|http 401|requires authentication|gh: command not found/.test(text)) return "signed_out";
  // GitHub answers a private repository the login cannot open exactly as it answers a repository that does not exist: no_access covers both, and its words say so.
  if (/saml|http 403|forbidden|resource not accessible|must have push access|insufficient_scopes|not accessible by|could not resolve to a repository/.test(text)) return "no_access";
  if (/could not resolve to a pullrequest|not_found|http 404|not found/.test(text)) return "not_found";
  return null;
}

/** When a rate-limit answer lets the machine try again: its own reset time when it gave one, else a quarter hour. */
export function retryAfter(result: GhResult, now: number, resetAt?: string): number {
  const header = /retry-after:?\s*(\d+)/i.exec(result.stderr);
  if (header) return now + Math.min(Number(header[1]), 3600) * 1000;
  const reset = resetAt ? Date.parse(resetAt) : NaN;
  return Number.isFinite(reset) && reset > now ? Math.min(reset, now + 3600_000) : now + 15 * 60_000;
}

// ── turning GitHub's answer into a report ────────────────────────────────────

const ms = (iso: unknown): number | undefined => {
  const t = typeof iso === "string" ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : undefined;
};
const lower = (s: unknown): string | undefined => (typeof s === "string" && s ? s.toLowerCase() : undefined);

const words = (n: any): string => String(n?.body ?? "").slice(0, NOTE_BODY_MAX);

function author(n: any): Pick<ReportNote, "author_login" | "author_id" | "author_type"> {
  const a = n?.author;
  return a ? { author_login: a.login, author_type: a.__typename, ...(a.databaseId != null ? { author_id: String(a.databaseId) } : {}) } : {};
}

function comment(n: any, kind: "comment" | "line"): ReportNote | null {
  // A line comment is written into a draft and said when its review goes out: publishedAt is when anyone could read it.
  const created = ms(n?.publishedAt) ?? ms(n?.createdAt);
  if (n?.databaseId == null || created === undefined) return null;
  const edited = ms(n.lastEditedAt);
  return {
    kind, github_id: n.databaseId, created_at: created, ...(edited !== undefined ? { edited_at: edited } : {}),
    ...author(n), author_association: n.authorAssociation, body: words(n), html_url: n.url,
    ...(kind === "line" ? { file_path: n.path, line_number: n.line ?? n.originalLine ?? undefined, in_reply_to_id: n.replyTo?.databaseId ?? undefined } : {}),
  };
}

function review(n: any): ReportNote[] {
  const state = lower(n?.state);
  // A pending review is the viewer's own draft: nobody else has seen it.
  if (n?.databaseId == null || !state || state === "pending") return [];
  const at = ms(n.submittedAt);
  if (at === undefined) return [];
  const edited = ms(n.lastEditedAt);
  const own: ReportNote = {
    kind: "review", github_id: n.databaseId, created_at: at, ...(edited !== undefined ? { edited_at: edited } : {}),
    ...author(n), author_association: n.authorAssociation, body: words(n), html_url: n.url, review_state: state,
  };
  const lines = (n.comments?.nodes ?? []).map((c: any) => comment(c, "line")).filter(Boolean).map((l: ReportNote) => ({ ...l, review_id: n.databaseId })) as ReportNote[];
  return [own, ...lines];
}

const NOT_FAILED = new Set(["success", "neutral", "skipped", "cancelled"]);

/**
 * The checks of the newest commit. The query reads a hundred, and what is kept is the forty that matter most: the
 * failing first, then the running, then the rest. With more than a hundred, the bad one may be on a page not read: when
 * GitHub's own rollup says failing or pending and nothing in the list does, a check stands in for the rest, so the
 * stored state is never green while the whole is not. With all of them read the list decides alone: the rollup also
 * calls a cancelled check a failure, which wakes nobody.
 */
function checksOf(pr: any): ReportRead["checks"] {
  const rollup = pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const nodes = rollup?.contexts?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  // A check with no time of its own (one still queued) gets one that stays the same: a look that says nothing new must read as the last one did.
  const still = ms(pr.createdAt) ?? 0;
  const all = nodes.map((c: any) => {
    if (c?.__typename === "StatusContext") {
      const pending = c.state === "PENDING" || c.state === "EXPECTED";
      return { name: String(c.context), status: pending ? "in_progress" : "completed", ...(pending ? {} : { conclusion: c.state === "SUCCESS" ? "success" : "failure" }), url: c.targetUrl ?? undefined, updated_at: ms(c.createdAt) ?? still };
    }
    return { name: String(c.name), status: lower(c.status) ?? "queued", conclusion: lower(c.conclusion), url: c.detailsUrl ?? undefined, updated_at: ms(c.completedAt) ?? ms(c.startedAt) ?? still, ...(c.databaseId != null ? { external_id: String(c.databaseId) } : {}) };
  });
  const failing = (c: { status: string; conclusion?: string }) => c.status === "completed" && !!c.conclusion && !NOT_FAILED.has(c.conclusion);
  const running = (c: { status: string }) => c.status !== "completed";
  const rank = (c: { status: string; conclusion?: string }) => (failing(c) ? 0 : running(c) ? 1 : 2);
  const sorted = all.map((c: any, i: number) => ({ c, i })).sort((a: any, b: any) => rank(a.c) - rank(b.c) || a.i - b.i).map((x: any) => x.c);
  const newest = all.reduce((at: number, c: any) => Math.max(at, c.updated_at), still);
  const state = rollup.contexts.pageInfo?.hasNextPage && typeof rollup.state === "string" ? rollup.state : "";
  if ((state === "FAILURE" || state === "ERROR") && !sorted.some(failing)) sorted.unshift({ name: "other checks", status: "completed", conclusion: "failure", updated_at: newest });
  else if ((state === "PENDING" || state === "EXPECTED") && !sorted.some((c: any) => failing(c) || running(c))) sorted.unshift({ name: "other checks", status: "in_progress", updated_at: newest });
  return sorted.slice(0, PAGE.checks);
}

export function readOf(pr: any): ReportRead | null {
  const created = ms(pr?.createdAt);
  const updated = ms(pr?.updatedAt);
  if (!pr || created === undefined || updated === undefined || !pr.author?.login) return null;
  const mergeable = pr.mergeable === "MERGEABLE" ? true : pr.mergeable === "CONFLICTING" ? false : null;
  return {
    title: String(pr.title ?? ""),
    state: pr.merged ? "merged" : pr.state === "CLOSED" ? "closed" : "open",
    draft: !!pr.isDraft, head_ref: pr.headRefName, base_ref: pr.baseRefName, head_sha: pr.headRefOid,
    mergeable, mergeable_state: lower(pr.mergeStateStatus), review_decision: lower(pr.reviewDecision),
    author_login: pr.author.login, ...(pr.author.databaseId != null ? { author_id: String(pr.author.databaseId) } : {}),
    created_at: created, updated_at: updated, checks: checksOf(pr),
  };
}

/** Everything the page holds, newest last, one per GitHub id. */
function notesOf(pr: any): ReportNote[] {
  const out = new Map<string, ReportNote>();
  for (const n of pr?.comments?.nodes ?? []) { const c = comment(n, "comment"); if (c) out.set(`comment:${c.github_id}`, c); }
  for (const n of pr?.reviews?.nodes ?? []) for (const r of review(n)) out.set(`${r.kind}:${r.github_id}`, r);
  return [...out.values()].sort((a, b) => a.created_at - b.created_at);
}

const oldest = (nodes: any[] | undefined, key: string): number | undefined =>
  (nodes ?? []).reduce<number | undefined>((at, n) => { const t = ms(n?.[key]); return t === undefined ? at : at === undefined ? t : Math.min(at, t); }, undefined);

// ── the whole look ───────────────────────────────────────────────────────────

export type LookDeps = { run: RunGh; now: () => number };

type Answer = { data?: Record<string, any>; errors?: Array<{ type?: string; message?: string; path?: unknown[] }> };

async function ask(deps: LookDeps, q: { query: string; variables: Record<string, unknown> }): Promise<{ answer?: Answer; failure?: { problem: WatchProblem | null; result: GhResult } }> {
  const result = await deps.run(["api", "graphql", "--input", "-"], JSON.stringify(q));
  let answer: Answer | undefined;
  try { answer = result.stdout.trim() ? JSON.parse(result.stdout) : undefined; } catch { answer = undefined; }
  // gh exits non-zero when the answer holds errors, but a partly answered query (one pull request gone) still carries data.
  // The query always asks for rateLimit, so an answer that holds it is a real one, whole or partial.
  if (answer?.data?.rateLimit) return { answer };
  return { failure: { problem: classifyFailure(result, answer?.errors), result } };
}

/**
 * Look at every target in one request, then page backwards for those whose first page did not reach `since`.
 * A pull request that cannot be read is told apart from the others: one gone or private does not stop the rest.
 */
export async function lookAt(targets: WatchTarget[], deps: LookDeps): Promise<{ looks: Map<number, Look>; rateLimited?: number }> {
  const looks = new Map<number, Look>();
  if (targets.length === 0) return { looks };
  const now = deps.now();
  const first = await ask(deps, lookQuery(targets));
  if (!first.answer) {
    const problem = first.failure?.problem;
    if (problem === "rate_limited") return { looks, rateLimited: retryAfter(first.failure!.result, now) };
    if (problem) targets.forEach((_, i) => looks.set(i, { ok: false, problem }));
    return { looks };
  }
  const { data = {}, errors = [] } = first.answer;
  const resetAt: string | undefined = data.rateLimit?.resetAt;
  if (typeof data.rateLimit?.remaining === "number" && data.rateLimit.remaining < 50) return { looks, rateLimited: retryAfter({ code: 0, stdout: "", stderr: "" }, now, resetAt) };

  const pending: Array<{ index: number; pr: any }> = [];
  targets.forEach((t, i) => {
    const pr = data[`p${i}`]?.pullRequest;
    if (pr) { pending.push({ index: i, pr }); return; }
    const mine = errors.filter((e) => Array.isArray(e.path) && e.path[0] === `p${i}`);
    // With no error to read: a repository that came back empty is one gh cannot open, one that came back with no such pull request is gone.
    const problem = classifyFailure({ code: 1, stdout: "", stderr: "" }, mine) ?? (data[`p${i}`] == null ? "no_access" : "not_found");
    looks.set(i, { ok: false, problem: problem === "rate_limited" ? "not_found" : problem });
  });

  const notes = new Map<number, Map<string, ReportNote>>();
  const truncated = new Set<number>();
  const cursors = new Map<number, { comments?: string; reviews?: string }>();
  const reach = (i: number, comments: any, reviews: any) => {
    const since = targets[i].since;
    const keep = notes.get(i) ?? new Map<string, ReportNote>();
    notes.set(i, keep);
    for (const n of notesOf({ comments, reviews })) keep.set(`${n.kind}:${n.github_id}`, n);
    const cursor: { comments?: string; reviews?: string } = {};
    // More pages exist and the oldest word on this one is still newer than what the server holds.
    if (comments?.pageInfo?.hasPreviousPage && (oldest(comments.nodes, "createdAt") ?? 0) > since) cursor.comments = comments.pageInfo.startCursor;
    if (reviews?.pageInfo?.hasPreviousPage && (oldest(reviews.nodes, "submittedAt") ?? 0) > since) cursor.reviews = reviews.pageInfo.startCursor;
    if ((reviews?.nodes ?? []).some((r: any) => r?.comments?.pageInfo?.hasNextPage)) truncated.add(i);
    cursors.set(i, cursor);
  };
  const reads = new Map<number, ReportRead | null>();
  const reader = data.viewer?.login ? { reader_login: String(data.viewer.login), ...(data.viewer.databaseId != null ? { reader_id: String(data.viewer.databaseId) } : {}) } : {};
  for (const { index, pr } of pending) { const read = readOf(pr); reads.set(index, read && { ...read, ...reader }); reach(index, pr.comments, pr.reviews); }

  for (let page = 0; page < PAGE.extraPages; page++) {
    const wants = [...cursors.entries()].filter(([, c]) => c.comments || c.reviews).map(([index, c]) => ({ index, target: targets[index], ...c }));
    if (wants.length === 0) break;
    const more = await ask(deps, olderQuery(wants));
    if (!more.answer) {
      // The first page is already in hand: report it, and say the rest is missing.
      for (const w of wants) truncated.add(w.index);
      break;
    }
    wants.forEach((w, k) => { const pr = more.answer!.data?.[`p${k}`]?.pullRequest; cursors.set(w.index, {}); if (pr) reach(w.index, pr.comments, pr.reviews); else truncated.add(w.index); });
  }
  for (const [i, c] of cursors) if (c.comments || c.reviews) truncated.add(i);

  for (const { index } of pending) {
    const read = reads.get(index);
    if (!read) { looks.set(index, { ok: false, problem: "not_found" }); continue; }
    const all = [...(notes.get(index)?.values() ?? [])].sort((a, b) => a.created_at - b.created_at);
    looks.set(index, { ok: true, read, notes: all.slice(-100), truncated: truncated.has(index) || all.length > 100 });
  }
  return { looks };
}

/** One pull request, read once for `cast pr shepherd on`: what it holds now is what the person already knows. */
export async function lookOnce(repository: string, number: number, deps: LookDeps): Promise<{ look: Extract<Look, { ok: true }> } | { problem: WatchProblem | "unknown" }> {
  const { looks, rateLimited } = await lookAt([{ repository, number, since: 0 }], deps);
  if (rateLimited) return { problem: "rate_limited" };
  const look = looks.get(0);
  if (!look) return { problem: "unknown" };
  return look.ok ? { look } : { problem: look.problem };
}

/** What a person reads when gh cannot read their pull request. */
export const PROBLEM_TEXT: Record<WatchProblem | "unknown", string> = {
  signed_out: "gh is signed out or not installed on this machine. Install it if needed and run `gh auth login`",
  no_access: "gh cannot open this repository: it has no access, or the name is wrong. Check the name, or sign gh in with an account that can read it",
  not_found: "gh cannot find this pull request. Check the number and the repository",
  rate_limited: "GitHub is rate limiting this machine. Try again in a few minutes",
  unknown: "gh could not read this pull request",
};
