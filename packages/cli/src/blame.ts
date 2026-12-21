// Line-level `cast blame`: a drop-in `git blame` whose author column shows the
// codecast session that wrote each line. git does the hard part locally
// (line-history tracking via `git blame --porcelain`); the server resolves the
// unique SHAs to sessions, first by each commit's Codecast-Session trailer
// (read here from git), then via file_changes commit rows, and uncommitted lines
// by content match against the caller's recent edits. Output mirrors git
// blame's default and porcelain formats byte-for-byte so editor integrations
// keep parsing it; porcelain mode carries the attribution as extra
// `codecast-*` header keys, which porcelain consumers ignore.

import { execFile, execFileSync } from "./proc.js";
import * as fs from "node:fs";
import * as path from "node:path";
import open from "open";
import { cliFetchRead } from "./cliHttp.js";
import { contentLinesToMatch as selectContentLines, extractSessionTrailer, overlapLinesBySha, sessionTrailerCount, type ContentLine } from "@codecast/shared/blame";
import { git } from "./code/codeGit.js";
import { defaultConfigDir } from "./config/configDir.js";
import { webBaseUrl } from "./config/readLocalConfig.js";


// Deep link to the session behind a blamed line. When the resolution carries
// the originating message id, anchor on it (#msg-<id>) so the conversation
// page scrolls straight to the exact edit; otherwise just open the session.
export function conversationDeepLink(ref: SessionRef): string {
  const base = `${webBaseUrl()}/conversation/${ref.conversation_id}`;
  return ref.message_id ? `${base}#msg-${ref.message_id}` : base;
}

export const ZERO_SHA = "0".repeat(40);
const MAX_WHO_LABEL = 48;
const RESOLVE_TIMEOUT_MS = 5000;

export interface BlameCommitMeta {
  author: string;
  authorTime: number;
  authorTz: string;
  summary: string;
  boundary: boolean;
}

export interface BlameLine {
  sha: string;
  finalLine: number;
  content: string;
}

export interface ParsedBlame {
  lines: BlameLine[];
  commits: Map<string, BlameCommitMeta>;
}

export interface SessionRef {
  conversation_id: string;
  title: string;
  author_name?: string;
  message_id?: string;
  // The line run the session worked under and its role, when it had them.
  run_id?: string;
  role_id?: string;
  role_handle?: string;
  // How the session was found: trailer, commit, hash, subject, overlap, edit.
  via?: string;
  priority?: { id: string; title: string | null; status: string }; // the session's priority, when readable (historyPriorities.ts)
}

export interface BlameResolution {
  // sha → the session that COMMITTED it (hash or subject+time match).
  bySha: Map<string, SessionRef>;
  // trimmed line text → the session whose edit WROTE it (content match).
  // Preferred over bySha: in /commit-style workflows the committing session
  // is a bot organizing other sessions' work — the authoring session is the
  // one whose reasoning you want to read.
  byLine: Map<string, SessionRef>;
  // sha → how many sessions a sweep commit names in its Codecast-Session
  // trailers. Such a commit carries several sessions' work, so the session
  // that ran `git commit` (found by hash, commit row or subject) wrote none
  // of it in particular and is never the answer for its lines.
  sweeps?: Map<string, number>;
}

export const EMPTY_RESOLUTION: BlameResolution = {
  bySha: new Map(),
  byLine: new Map(),
};

const HEADER_RE = /^([0-9a-f]{40}) (\d+) (\d+)(?: (\d+))?$/;

export function parseBlamePorcelain(output: string): ParsedBlame {
  const lines: BlameLine[] = [];
  const commits = new Map<string, BlameCommitMeta>();
  let currentSha: string | null = null;
  let currentFinalLine = 0;

  for (const raw of output.split("\n")) {
    if (raw.startsWith("\t")) {
      if (currentSha !== null) {
        lines.push({ sha: currentSha, finalLine: currentFinalLine, content: raw.slice(1) });
      }
      continue;
    }
    const header = raw.match(HEADER_RE);
    if (header) {
      currentSha = header[1];
      currentFinalLine = parseInt(header[3], 10);
      if (!commits.has(currentSha)) {
        commits.set(currentSha, {
          author: "",
          authorTime: 0,
          authorTz: "+0000",
          summary: "",
          boundary: false,
        });
      }
      continue;
    }
    if (currentSha === null) continue;
    const meta = commits.get(currentSha)!;
    const space = raw.indexOf(" ");
    const key = space === -1 ? raw : raw.slice(0, space);
    const value = space === -1 ? "" : raw.slice(space + 1);
    switch (key) {
      case "author":
        meta.author = value;
        break;
      case "author-time":
        meta.authorTime = parseInt(value, 10);
        break;
      case "author-tz":
        meta.authorTz = value;
        break;
      case "summary":
        meta.summary = value;
        break;
      case "boundary":
        meta.boundary = true;
        break;
    }
  }
  return { lines, commits };
}

// git renders the timestamp in the commit author's own timezone.
export function formatGitDate(epochSeconds: number, tz: string): string {
  const m = tz.match(/^([+-])(\d{2})(\d{2})$/);
  const offsetMinutes = m ? (m[1] === "-" ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10)) : 0;
  const d = new Date((epochSeconds + offsetMinutes * 60) * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${tz}`
  );
}

// The author-column replacement: session short id + the human who ran it +
// title — e.g. `jx74qbm Samvit Agent prompt guardrails`. Parens would break
// editor regexes that scan for the `(...)` group, so strip them. First name
// only keeps the column tight while still showing who owns the work.
export function sessionLabel(ref: SessionRef): string {
  const clean = (s: string) => s.replace(/[()\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
  const title = clean(ref.title);
  const first = ref.author_name ? clean(ref.author_name).split(" ")[0] : "";
  const label = first
    ? `${ref.conversation_id.slice(0, 7)} ${first} ${title}`
    : `${ref.conversation_id.slice(0, 7)} ${title}`;
  return label.length > MAX_WHO_LABEL ? label.slice(0, MAX_WHO_LABEL - 2) + ".." : label;
}

/** The session behind one blamed line: the authoring session (content match)
 *  beats the committing session (sha match). */
export function sessionForLine(line: BlameLine, resolution: BlameResolution): SessionRef | undefined {
  return resolution.byLine.get(line.content.trim()) ?? resolution.bySha.get(line.sha);
}

function whoFor(line: BlameLine, meta: BlameCommitMeta, resolution: BlameResolution): string {
  const ref = sessionForLine(line, resolution);
  return ref ? sessionLabel(ref) : meta.author;
}

/**
 * Render git blame's default format: `<sha> (<who> <date> <lineno>) <content>`.
 * Layout rules measured from git itself: sha displays at displayLen chars
 * (boundary commits show `^` plus a one-shorter sha so columns stay aligned;
 * uncommitted lines show all zeros), the who column pads to the longest who
 * string, and line numbers right-align to the widest number.
 */
export function formatDefaultBlame(
  parsed: ParsedBlame,
  resolution: BlameResolution,
  displayLen: number,
): string {
  const rows = parsed.lines.map((line) => {
    const meta = parsed.commits.get(line.sha)!;
    const sha =
      line.sha === ZERO_SHA
        ? "0".repeat(displayLen)
        : meta.boundary
          ? "^" + line.sha.slice(0, displayLen - 1)
          : line.sha.slice(0, displayLen);
    return {
      sha,
      who: whoFor(line, meta, resolution),
      date: formatGitDate(meta.authorTime, meta.authorTz),
      lineNo: line.finalLine,
      content: line.content,
    };
  });

  const whoWidth = Math.max(0, ...rows.map((r) => r.who.length));
  const numWidth = Math.max(1, ...rows.map((r) => String(r.lineNo).length));
  return rows
    .map(
      (r) =>
        `${r.sha} (${r.who.padEnd(whoWidth)} ${r.date} ${String(r.lineNo).padStart(numWidth)}) ${r.content}`,
    )
    .join("\n");
}

/**
 * Re-emit git's porcelain output with `codecast-*` keys injected after each
 * `summary` line (i.e. in every block that carries full commit headers: once
 * per commit in --porcelain, every line in --line-porcelain). For the
 * all-zeros uncommitted pseudo-commit, attribution is per-line, so look ahead
 * to the block's content line and use its match.
 */
export function augmentPorcelain(raw: string, resolution: BlameResolution): string {
  const lines = raw.split("\n");
  const out: string[] = [];
  let currentSha: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    out.push(line);
    const header = line.match(HEADER_RE);
    if (header) {
      currentSha = header[1];
      continue;
    }
    if (!line.startsWith("summary ") || currentSha === null) continue;

    let ref: SessionRef | undefined;
    if (currentSha === ZERO_SHA) {
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].startsWith("\t")) {
          ref = resolution.byLine.get(lines[j].slice(1).trim());
          break;
        }
        if (HEADER_RE.test(lines[j])) break;
      }
    } else {
      ref = resolution.bySha.get(currentSha);
    }
    if (!ref) continue;

    out.push(`codecast-session ${ref.conversation_id.slice(0, 7)}`);
    out.push(`codecast-conversation ${ref.conversation_id}`);
    out.push(`codecast-title ${ref.title.replace(/[\r\n]/g, " ")}`);
    if (ref.author_name) out.push(`codecast-author ${ref.author_name.replace(/[\r\n]/g, " ")}`);
    out.push(`codecast-url https://codecast.sh/conversation/${ref.conversation_id}`);
    if (ref.message_id) out.push(`codecast-message ${ref.message_id}`);
    if (ref.via) out.push(`codecast-via ${ref.via}`);
  }
  return out.join("\n");
}

export type { ContentLine };

export function contentLinesToMatch(parsed: ParsedBlame, nowMs: number): ContentLine[] {
  return selectContentLines(
    parsed.lines.map((line) => ({
      text: line.content,
      uncommitted: line.sha === ZERO_SHA,
      authorMs: (parsed.commits.get(line.sha)?.authorTime ?? 0) * 1000 || undefined,
    })),
    nowMs,
  );
}

function execGit(args: string[], cwd: string): Promise<{ stdout: string; stderr: string }> {
  if (!fs.existsSync(cwd)) return Promise.reject(new Error(`No such directory: ${cwd} (relative paths are read from ${process.cwd()})`));
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, maxBuffer: 256 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve({ stdout, stderr });
    });
  });
}

export interface CommitDescriptor {
  sha: string;
  // Blame porcelain's summary + author-time (ms): lets the server fall back to
  // subject/timestamp matching when the session's commit output carried no
  // parseable hash (compound commands, -q, custom helpers).
  summary?: string;
  author_time?: number;
  // The conversation id the commit's Codecast-Session trailer names: the
  // session's own record of the commit, which the server checks first.
  session?: string;
  // The commit's normalized lines in this file, for the server's line-overlap
  // match against what sessions wrote. Sent only for commits with no trailer.
  lines?: string[];
}

// sha → the conversation its Codecast-Session trailer names, read from the
// commit objects in one `git cat-file --batch`. The shas go in on stdin, so a
// file with any number of blamed commits fits, and a commit git cannot read (a
// shallow clone missing it) answers "missing" and costs only itself.
export async function readSessionTrailers(shas: string[], cwd: string, sweeps?: Map<string, number>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const wanted = [...new Set(shas)].filter((sha) => /^[0-9a-f]{4,64}$/i.test(sha));
  if (wanted.length === 0) return found;
  let out: Buffer;
  try {
    out = await git(cwd, ["cat-file", "--batch"], { buffer: true, input: `${wanted.join("\n")}\n`, maxBuffer: 256 * 1024 * 1024, timeoutMs: 120_000 });
  } catch {
    return found; // Attribution falls back to the server's other evidence.
  }
  // Each answer is "<sha> <type> <size>\n<size bytes>\n", or "<name> missing\n".
  let at = 0;
  while (at < out.length) {
    const eol = out.indexOf(0x0a, at);
    if (eol < 0) break;
    const [sha, type, size] = out.toString("utf-8", at, eol).split(" ");
    at = eol + 1;
    if (size === undefined) continue;
    const body = out.subarray(at, at + Number(size));
    at += Number(size) + 1;
    if (type !== "commit") continue;
    const text = body.toString("utf-8");
    const headerEnd = text.indexOf("\n\n");
    const message = headerEnd < 0 ? "" : text.slice(headerEnd + 2);
    const count = sessionTrailerCount(message);
    if (count > 1) {
      sweeps?.set(sha, count);
      continue;
    }
    const session = extractSessionTrailer(message);
    if (session) found.set(sha, session);
  }
  return found;
}

export async function resolveSessions(
  siteUrl: string,
  apiToken: string,
  commits: CommitDescriptor[],
  filePath: string | undefined,
  contentLines: ContentLine[],
): Promise<BlameResolution> {
  if (commits.length === 0 && contentLines.length === 0) return EMPTY_RESOLUTION;
  try {
    return await postResolve(siteUrl, apiToken, commits, filePath, contentLines);
  } catch (error) {
    // A backend older than the overlap match rejects the unknown `lines`
    // field (closed validators); the rest of the answer is still worth having.
    if (!commits.some((c) => c.lines) || !(error instanceof Error && error.message === "Internal error")) throw error;
    return postResolve(siteUrl, apiToken, commits.map(({ lines: _lines, ...c }) => c), filePath, contentLines);
  }
}

async function postResolve(
  siteUrl: string,
  apiToken: string,
  commits: CommitDescriptor[],
  filePath: string | undefined,
  contentLines: ContentLine[],
): Promise<BlameResolution> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RESOLVE_TIMEOUT_MS);
  try {
    const response = await cliFetchRead(`${siteUrl}/cli/blame/resolve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        api_token: apiToken,
        commits,
        file_path: filePath,
        content_lines: contentLines,
      }),
      signal: controller.signal,
    });
    const result = (await response.json()) as {
      error?: string;
      resolved?: Record<string, SessionRef>;
      // Array of {line, ...} pairs — line text can't be a Convex field name.
      line_matches?: Array<SessionRef & { line: string }>;
    };
    if (result.error) throw new Error(result.error);
    return {
      bySha: new Map(Object.entries(result.resolved ?? {})),
      byLine: new Map((result.line_matches ?? []).map((u) => [u.line, u])),
    };
  } finally {
    clearTimeout(timer);
  }
}

// Turn parsed blame porcelain into a session resolution. Builds the commit
// descriptors (sha + trailer session + summary + author-time, for the tiered
// server match) and
// the content-line list (for authoring-session attribution), then calls the
// resolve endpoint. Degrades to no attribution on any failure — a blame must
// stay a faithful git blame even when the network blinks.
export async function resolveFromParsed(
  parsed: ParsedBlame,
  absFilePath: string,
  config: { auth_token?: string; convex_url?: string },
): Promise<BlameResolution> {
  if (!config.auth_token || !config.convex_url) return EMPTY_RESOLUTION;
  const shas = [...new Set(parsed.lines.map((l) => l.sha))].filter((s) => s !== ZERO_SHA);
  const sweeps = new Map<string, number>();
  const trailers = await readSessionTrailers(shas, path.dirname(absFilePath), sweeps);
  const overlapLines = overlapLinesBySha(
    parsed.lines
      .filter((line) => line.sha !== ZERO_SHA && !trailers.has(line.sha))
      .map((line) => ({ sha: line.sha, text: line.content, authorMs: (parsed.commits.get(line.sha)?.authorTime ?? 0) * 1000 || undefined })),
    Date.now(),
  );
  const commits: CommitDescriptor[] = shas.map((sha) => {
    const meta = parsed.commits.get(sha);
    return {
      sha,
      summary: meta?.summary || undefined,
      author_time: meta?.authorTime ? meta.authorTime * 1000 : undefined,
      session: trailers.get(sha),
      lines: overlapLines.get(sha),
    };
  });
  const contentLines = contentLinesToMatch(parsed, Date.now());
  const siteUrl = config.convex_url.replace(".cloud", ".site");
  try {
    const resolution = await resolveSessions(siteUrl, config.auth_token, commits, absFilePath, contentLines);
    if (sweeps.size === 0) return resolution;
    // A sweep's lines belong to whoever wrote them: keep an overlap match,
    // drop an answer that only found the session that committed the sweep.
    const bySha = new Map([...resolution.bySha].filter(([sha, ref]) => !sweeps.has(sha) || ref.via === "overlap"));
    return { ...resolution, bySha, sweeps };
  } catch (error) {
    console.error(
      `cast blame: session resolution unavailable (${error instanceof Error ? error.message : error})`,
    );
    return EMPTY_RESOLUTION;
  }
}

export interface BlameCommandOptions {
  ranges: string[];
  rev?: string;
  ignoreWhitespace?: boolean;
  porcelain?: boolean;
  linePorcelain?: boolean;
  abbrev?: number;
  // commander maps --no-sessions onto `sessions: false`
  sessions?: boolean;
}

export async function runBlameCommand(
  filePath: string,
  options: BlameCommandOptions,
  config: { auth_token?: string; convex_url?: string },
): Promise<void> {
  const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath);
  const cwd = path.dirname(absPath);

  const porcelainFlag = options.linePorcelain ? "--line-porcelain" : "--porcelain";
  const gitArgs = [
    "blame",
    porcelainFlag,
    ...options.ranges.flatMap((r) => ["-L", r]),
    ...(options.ignoreWhitespace ? ["-w"] : []),
    ...(options.rev ? [options.rev] : []),
    "--",
    absPath,
  ];

  const { stdout: rawPorcelain } = await execGit(gitArgs, cwd);
  const parsed = parseBlamePorcelain(rawPorcelain);

  const wantSessions = options.sessions !== false && config.auth_token && config.convex_url;
  const resolution = wantSessions
    ? await resolveFromParsed(parsed, absPath, config)
    : EMPTY_RESOLUTION;

  if (options.porcelain || options.linePorcelain) {
    process.stdout.write(augmentPorcelain(rawPorcelain, resolution));
    return;
  }

  let displayLen = 8;
  if (options.abbrev) {
    displayLen = options.abbrev + 1;
  } else {
    // git blame's default sha column is the repo's auto-scaled abbrev + 1
    // (one reserved for the boundary caret).
    try {
      const { stdout } = await execGit(["rev-parse", "--short", "HEAD"], cwd);
      displayLen = stdout.trim().length + 1;
    } catch {
      // keep the fallback
    }
  }

  if (parsed.lines.length > 0) console.log(formatDefaultBlame(parsed, resolution, displayLen));
  (await import("./historyPriorities.js")).printBlamePriorities(parsed, resolution);
}

// ── vim-fugitive integration ────────────────────────────────────────────────
// Fugitive renders its blame window from the text of plain `git blame
// --show-number` and parses each line only by the leading SHA and the
// `( … lineno)` columns (autoload/fugitive.vim s:BlameCommitFileLnum) — never
// the author text. So we keep every column byte-identical and swap ONLY the
// author for a session label. The git executable fugitive shells out to is
// g:fugitive_git_executable; pointing it at the shim (scripts/fugitive-git in
// this package, installed to ~/.codecast) routes blame through here.

// Unambiguous boundary between the author field and the rest of a standard
// blame line — git's fixed `YYYY-MM-DD HH:MM:SS ±ZZZZ` stamp, always present
// before the code and never inside the author.
const BLAME_DATE_RE = /\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [-+]\d{4}/;

// Rewrite standard `git blame` output, replacing the author column with the
// session label and re-padding it, while leaving sha / line-number / code
// columns exactly as git produced them. `standardOut` and `parsed.lines`
// describe the SAME lines in the same order (same blame invocation), so we zip
// by index to recover each line's full sha + code text for lookup.
export function rewriteFugitiveBlame(
  standardOut: string,
  parsed: ParsedBlame,
  resolution: BlameResolution,
): string {
  const hadTrailingNewline = standardOut.endsWith("\n");
  const rawLines = standardOut.split("\n");
  if (hadTrailingNewline) rawLines.pop();
  // If the two views disagree on line count, a zip would mis-attribute — hand
  // back real git's bytes untouched rather than risk it.
  if (rawLines.length !== parsed.lines.length) return standardOut;

  type Row = { prefix: string; who: string; dateOnward: string } | { raw: string };
  const rows: Row[] = rawLines.map((line, i) => {
    const date = line.match(BLAME_DATE_RE);
    const open = line.indexOf("(");
    if (!date || date.index === undefined || open === -1 || open > date.index) {
      return { raw: line };
    }
    const originalAuthor = line.slice(open + 1, date.index).replace(/\s+$/, "");
    const ref =
      resolution.byLine.get(parsed.lines[i].content.trim()) ??
      resolution.bySha.get(parsed.lines[i].sha);
    return {
      prefix: line.slice(0, open + 1),
      who: ref ? sessionLabel(ref) : originalAuthor,
      dateOnward: line.slice(date.index),
    };
  });

  const width = Math.max(0, ...rows.map((r) => ("who" in r ? r.who.length : 0)));
  const out = rows
    .map((r) => ("raw" in r ? r.raw : `${r.prefix}${r.who.padEnd(width)} ${r.dateOnward}`))
    .join("\n");
  return hadTrailingNewline ? out + "\n" : out;
}

function buildPorcelainArgv(argv: string[], blameIdx: number): string[] {
  const copy = [...argv];
  copy.splice(blameIdx + 1, 0, "--porcelain");
  return copy;
}

function fugitiveFilePath(argv: string[]): string | null {
  const ddIdx = argv.lastIndexOf("--");
  const file = ddIdx !== -1 ? argv[ddIdx + 1] : undefined;
  if (!file) return null;
  return path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
}

function execGitRaw(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd: process.cwd(), maxBuffer: 256 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function resolveOnPath(cmd: string, fallback: string): string {
  try {
    return execFileSync("command", ["-v", cmd], { shell: "/bin/bash" }).toString().trim() || fallback;
  } catch {
    return fallback;
  }
}

// Write the fugitive git shim to ~/.codecast/fugitive-git with the real git and
// cast paths baked in (fugitive's job env may not share your shell PATH), then
// tell the user the one line to add to their vimrc.
export function installFugitiveShim(): void {
  const realGit = resolveOnPath("git", "/usr/bin/git");
  const castBin = resolveOnPath("cast", process.argv[1] ?? "cast");
  const dir = defaultConfigDir();
  const shimPath = path.join(dir, "fugitive-git");
  const shim = `#!/usr/bin/env bash
# vim-fugitive git shim for \`cast blame\` — generated by \`cast blame --install-fugitive\`.
# Passes every git call through to real git, except \`blame\`, which cast rewrites
# to show codecast session names in the author column (falling back to real git
# on any failure). Set in your vimrc:
#     let g:fugitive_git_executable = expand('~/.codecast/fugitive-git')
CAST_BIN="${castBin}"
REAL_GIT="${realGit}"

sub=""
skip=0
for a in "$@"; do
  if [ "$skip" = 1 ]; then skip=0; continue; fi
  case "$a" in
    -c|-C|--git-dir|--work-tree|--namespace|--exec-path|--super-prefix) skip=1 ;;
    -*) ;;
    *) sub="$a"; break ;;
  esac
done

if [ "$sub" = "blame" ]; then
  exec "$CAST_BIN" __fugitive_blame@@ "$@"
fi
exec "$REAL_GIT" "$@"
`;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(shimPath, shim, { mode: 0o755 });

  // Vim integration: point fugitive at the shim AND map <CR> in a blame window
  // to open the codecast conversation for the line under the cursor (falling
  // back to fugitive's own commit view when the line has no session).
  const vimPath = path.join(dir, "fugitive.vim");
  const vimIntegration = `" codecast × vim-fugitive — generated by \`cast blame --install-fugitive\`.
" Route fugitive's git through the shim so :Git blame shows session names, and
" make <CR> on a blamed line open the codecast conversation that wrote it.
let g:fugitive_git_executable = expand('~/.codecast/fugitive-git')

" Fugitive's own <CR> action (open the commit) for lines we can't attribute.
function! s:CastBlameCommit() abort
  let l:sha = matchstr(getline('.'), '^\\^\\=\\zs\\x\\+')
  if !empty(l:sha) && l:sha !~# '^0\\+$'
    execute 'Gedit' l:sha
  endif
endfunction

function! s:CastBlameOpen() abort
  let l:line = getline('.')
  " Final line number = trailing digits of the annotation (everything up to the
  " first ')'), robust to spacing and to ')' appearing later in the code.
  let l:anno = matchstr(l:line, '^.\\{-}\\ze)')
  let l:lnum = matchstr(l:anno, '\\d\\+$')
  let l:st = fugitive#Result(bufnr(''))
  let l:gitdir = get(l:st, 'git_dir', '')
  let l:bf = get(l:st, 'blame_file', '')
  if empty(l:lnum) || empty(l:gitdir) || empty(l:bf)
    return s:CastBlameCommit()
  endif
  let l:file = fnamemodify(l:gitdir, ':h') . '/' . l:bf
  let l:url = trim(system('${castBin} __blame_conversation ' . shellescape(l:file) . ' ' . l:lnum))
  if v:shell_error == 0 && l:url =~# '^https\\?://'
    redraw | echo 'codecast: ' . l:url
  else
    " No session for this line — fall back to fugitive's commit view.
    call s:CastBlameCommit()
  endif
endfunction

augroup CastBlameMaps
  autocmd!
  autocmd FileType fugitiveblame nnoremap <buffer> <silent> <CR> :call <SID>CastBlameOpen()<CR>
augroup END

" :Gslog — the session-log (:Gclog equivalent): list the sessions that shaped a
" file, newest first, in the quickfix list. <CR> opens that conversation; O
" opens the file as it was at that session's commit. Defaults to the current
" file; pass a path to log another.
function! s:CastSessionLog(file) abort
  let l:file = empty(a:file) ? expand('%:p') : fnamemodify(a:file, ':p')
  let l:out = systemlist('${castBin} blame --log --quickfix ' . shellescape(l:file))
  if v:shell_error != 0 || empty(l:out)
    echo 'cast: no codecast sessions resolved for this file'
    return
  endif
  " Tab-separated: <absfile>\\t<line>\\t<sha>\\t<relpath>\\t<display>
  let l:items = []
  let l:rev = []
  for l:line in l:out
    let l:f = split(l:line, '\\t', 1)
    if len(l:f) >= 5
      call add(l:items, {'filename': l:f[0], 'lnum': str2nr(l:f[1]), 'text': l:f[4]})
      call add(l:rev, {'sha': l:f[2], 'relpath': l:f[3]})
    endif
  endfor
  call setqflist([], ' ', {'title': 'cast session log', 'items': l:items})
  copen
  " Current buffer is now the quickfix window — stash the rev list on it so the
  " O mapping (also buffer-local here) can read it by cursor index.
  let b:cast_log_rev = l:rev
  nnoremap <buffer> <silent> <CR> :call <SID>CastSessionLogOpen()<CR>
  nnoremap <buffer> <silent> O :call <SID>CastSessionLogRevision()<CR>
endfunction

" <CR>: open the conversation for the entry under the cursor (reusing the
" single-line resolve path); fall back to jumping to the file line.
function! s:CastSessionLogOpen() abort
  let l:idx = line('.') - 1
  let l:items = getqflist()
  if l:idx < 0 || l:idx >= len(l:items) | return | endif
  let l:it = l:items[l:idx]
  let l:file = bufname(l:it.bufnr)
  let l:url = trim(system('${castBin} __blame_conversation ' . shellescape(l:file) . ' ' . l:it.lnum))
  if v:shell_error == 0 && l:url =~# '^https\\?://'
    redraw | echo 'codecast: ' . l:url
  else
    execute 'cc' (l:idx + 1)
  endif
endfunction

" O: open the file as it was at this session's newest commit (fugitive blob).
function! s:CastSessionLogRevision() abort
  let l:idx = line('.') - 1
  let l:rev = get(b:, 'cast_log_rev', [])
  if l:idx < 0 || l:idx >= len(l:rev) | return | endif
  let l:r = l:rev[l:idx]
  if empty(l:r.sha) || empty(l:r.relpath)
    echo 'cast: no committed revision for this session (uncommitted work only)'
    return
  endif
  " Open above the quickfix so the list stays put.
  wincmd k
  execute 'Gedit' l:r.sha . ':' . l:r.relpath
endfunction

command! -nargs=? -complete=file Gslog call s:CastSessionLog(<q-args>)
`;
  fs.writeFileSync(vimPath, vimIntegration);

  console.log(`Installed fugitive shim: ${shimPath}`);
  console.log(`  git  → ${realGit}`);
  console.log(`  cast → ${castBin}`);
  console.log(`Installed vim integration: ${vimPath}`);
  console.log(`\nAdd this to your vimrc (or init.vim), then restart vim:\n`);
  console.log(`    source ~/.codecast/fugitive.vim\n`);
  console.log(`Then:`);
  console.log(`  :Git blame  — author column shows the codecast session (<CR> opens it)`);
  console.log(`  :Gslog      — session log for the file; <CR> opens the conversation,`);
  console.log(`               O opens the file at that session's commit`);
}

/**
 * Filter mode invoked by the fugitive git shim. `argv` is the exact argument
 * vector fugitive passed to git (no leading "git"). We run real git verbatim
 * for the bytes fugitive expects, then — only for a human display blame —
 * overlay session labels onto the author column.
 */
export async function runFugitiveBlame(
  argv: string[],
  config: { auth_token?: string; convex_url?: string },
): Promise<void> {
  const blameIdx = argv.indexOf("blame");
  // Fugitive also runs blame for navigation with -s (no author column) or
  // machine formats — nothing to rewrite there, pass straight through.
  const navOnly = argv.some(
    (a) => a === "-s" || a === "--porcelain" || a === "--line-porcelain" || a === "--incremental",
  );
  if (blameIdx === -1 || navOnly) {
    process.stdout.write(await execGitRaw(argv));
    return;
  }

  // Real annotation first; everything after is best-effort and falls back to
  // these exact bytes so fugitive's blame can never break on our account.
  let standardOut: string;
  try {
    standardOut = await execGitRaw(argv);
  } catch (err: any) {
    // Real git failed (bad range, unknown rev): surface its own error.
    if (err?.stderr) process.stderr.write(err.stderr);
    process.exitCode = typeof err?.code === "number" ? err.code : 1;
    return;
  }

  try {
    const porcelain = await execGitRaw(buildPorcelainArgv(argv, blameIdx));
    const parsed = parseBlamePorcelain(porcelain);
    const filePath = fugitiveFilePath(argv);
    const resolution = filePath
      ? await resolveFromParsed(parsed, filePath, config)
      : EMPTY_RESOLUTION;
    process.stdout.write(rewriteFugitiveBlame(standardOut, parsed, resolution));
  } catch {
    process.stdout.write(standardOut);
  }
}

/**
 * Resolve a single blamed line to its codecast conversation and open it. Used
 * by the fugitive <CR> mapping: blame just that one line (fast), resolve it,
 * print the conversation deep-link and open it in the browser. Exit non-zero
 * when the line has no session so the editor can fall back to its own action.
 */
export async function runBlameConversation(
  file: string,
  lnum: number,
  config: { auth_token?: string; convex_url?: string },
): Promise<void> {
  if (!file || !Number.isFinite(lnum) || lnum < 1) {
    process.exitCode = 1;
    return;
  }
  const absPath = path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
  const cwd = path.dirname(absPath);

  let porcelain: string;
  try {
    porcelain = (
      await execGit(["blame", "-L", `${lnum},${lnum}`, "--porcelain", "--", absPath], cwd)
    ).stdout;
  } catch {
    process.exitCode = 1;
    return;
  }

  const parsed = parseBlamePorcelain(porcelain);
  if (parsed.lines.length === 0) {
    process.exitCode = 1;
    return;
  }

  const resolution = await resolveFromParsed(parsed, absPath, config);
  const line = parsed.lines[0];
  const ref = resolution.byLine.get(line.content.trim()) ?? resolution.bySha.get(line.sha);
  if (!ref) {
    process.exitCode = 1;
    return;
  }

  const url = conversationDeepLink(ref);
  console.log(url);
  try {
    await open(url);
  } catch {
    // Headless/SSH: printing the url is enough for the editor to surface it.
  }
}

// ── Session log (`:Gclog` equivalent) ───────────────────────────────────────
// Group a file's blame by the session that wrote each line: which sessions
// shaped this file, how much, and when. The session equivalent of `git log
// --follow <file>` / fugitive's :Gclog.

export interface SessionLogEntry {
  conversationId: string;
  shortId: string;
  label: string;
  authorName?: string;
  title: string;
  lineCount: number;
  firstLine: number; // smallest line number it owns — where to jump
  newestTime: number; // most recent author-time across its lines (sort key)
  oldestTime: number;
  newestSha: string; // newest COMMITTED sha this session touched ("" if only uncommitted)
  messageId?: string;
}

// Fold parsed blame + resolution into one entry per session, newest-touch
// first. Pure for testability. A line's session is its authoring session
// (content match) if known, else its committing session (sha match).
export function groupBlameBySession(
  parsed: ParsedBlame,
  resolution: BlameResolution,
): { entries: SessionLogEntry[]; attributed: number; total: number } {
  const byConv = new Map<string, SessionLogEntry>();
  const shaTime = new Map<string, number>(); // conv → author-time of its newestSha
  let attributed = 0;

  for (const line of parsed.lines) {
    const ref = resolution.byLine.get(line.content.trim()) ?? resolution.bySha.get(line.sha);
    if (!ref) continue;
    attributed++;
    const meta = parsed.commits.get(line.sha);
    const t = meta?.authorTime ? meta.authorTime * 1000 : 0;
    const committed = line.sha !== ZERO_SHA;
    const existing = byConv.get(ref.conversation_id);
    if (!existing) {
      byConv.set(ref.conversation_id, {
        conversationId: ref.conversation_id,
        shortId: ref.conversation_id.slice(0, 7),
        label: sessionLabel(ref),
        authorName: ref.author_name,
        title: ref.title,
        lineCount: 1,
        firstLine: line.finalLine,
        newestTime: t,
        oldestTime: t,
        newestSha: committed ? line.sha : "",
        messageId: ref.message_id,
      });
      if (committed) shaTime.set(ref.conversation_id, t);
    } else {
      existing.lineCount++;
      existing.firstLine = Math.min(existing.firstLine, line.finalLine);
      existing.newestTime = Math.max(existing.newestTime, t);
      existing.oldestTime = existing.oldestTime === 0 ? t : Math.min(existing.oldestTime, t);
      // Track the newest COMMITTED sha so "open file at this state" lands on a
      // real revision even when the session also has uncommitted lines.
      if (committed && t >= (shaTime.get(ref.conversation_id) ?? -1)) {
        existing.newestSha = line.sha;
        shaTime.set(ref.conversation_id, t);
      }
    }
  }

  const entries = [...byConv.values()].sort(
    (a, b) => b.newestTime - a.newestTime || b.lineCount - a.lineCount,
  );
  return { entries, attributed, total: parsed.lines.length };
}

function ymd(ms: number): string {
  if (!ms) return "????-??-??";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/**
 * `cast blame --log <file>`: list the sessions that shaped a file, newest
 * first. Human table by default; `--quickfix` emits `<file>:<line>: <msg>`
 * lines for the vim :Gslog quickfix integration (each entry's line lets <CR>
 * resolve+open the conversation via the existing single-line path).
 */
export async function runBlameLog(
  file: string,
  options: { quickfix?: boolean; rev?: string },
  config: { auth_token?: string; convex_url?: string },
): Promise<void> {
  const absPath = path.isAbsolute(file) ? file : path.resolve(process.cwd(), file);
  const cwd = path.dirname(absPath);

  let porcelain: string;
  try {
    porcelain = (
      await execGit(["blame", "--porcelain", ...(options.rev ? [options.rev] : []), "--", absPath], cwd)
    ).stdout;
  } catch (err: any) {
    process.stderr.write((err?.message ?? String(err)) + "\n");
    process.exitCode = 1;
    return;
  }

  const parsed = parseBlamePorcelain(porcelain);
  const resolution = await resolveFromParsed(parsed, absPath, config);
  const { entries, attributed, total } = groupBlameBySession(parsed, resolution);

  // Repo-relative path (same for all entries) so the editor can open the file
  // at a session's revision via `<sha>:<relpath>`.
  let relPath = "";
  try {
    relPath = (await execGit(["ls-files", "--full-name", "--", absPath], cwd)).stdout.trim();
  } catch {
    // not tracked / not a repo — leave empty; revision-open just won't apply
  }

  if (options.quickfix) {
    // Tab-separated, fully controlled (vim splits on \t): the editor builds
    // quickfix items from <file>/<line>/<display> and keeps <sha>/<relpath> to
    // open the file at that session's revision.
    for (const e of entries) {
      const display = `${e.label}  ·  ${e.lineCount} lines  ·  ${ymd(e.newestTime)}`;
      process.stdout.write(
        `${absPath}\t${e.firstLine}\t${e.newestSha}\t${relPath}\t${display}\n`,
      );
    }
    return;
  }

  const rel = file.replace(process.env.HOME || "", "~");
  console.log(`Sessions that shaped ${rel}  (${attributed}/${total} lines attributed)\n`);
  if (entries.length === 0) {
    console.log("  (no codecast sessions resolved for this file)");
    return;
  }
  const wAuthor = Math.max(6, ...entries.map((e) => (e.authorName?.split(" ")[0] ?? "").length));
  for (const e of entries) {
    const author = (e.authorName?.split(" ")[0] ?? "").padEnd(wAuthor);
    const title = e.title.length > 40 ? e.title.slice(0, 38) + ".." : e.title;
    const range = ymd(e.oldestTime) === ymd(e.newestTime) ? ymd(e.newestTime) : `${ymd(e.oldestTime)}→${ymd(e.newestTime)}`;
    const sha = (e.newestSha || "").slice(0, 9).padEnd(9);
    console.log(
      `  ${e.shortId}  ${author}  ${sha}  ${title.padEnd(40)}  ${String(e.lineCount).padStart(4)} lines  ${range}`,
    );
  }
  console.log(
    `\n  <CR> opens the conversation · O opens the file at that session's commit (vim :Gslog)`,
  );
  console.log(
    `  Newest: https://codecast.sh/conversation/${entries[0].conversationId}`,
  );
}
