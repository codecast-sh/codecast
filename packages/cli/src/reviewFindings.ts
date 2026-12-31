// The finding line grammar a line reviewer files with its verdict, `cast flow review-verdict --note` or
// `cast task verdict --note` (templates/line/review.md). One finding per line:
//
//   <severity> <file>:<line>[-<end>] <what fails>[ -> <disposition>[ owner=<@role|user> due=<date>]]
//
// severity is one of blocker, high, medium, low, nit. Any line that does not
// parse is free text and stays in the verdict note as before; the findings
// become review_comments rows on the change and the task, and a deferred one is a promise
// (owner and due are refused server-side when missing).

import { isOlderBackendRefusal } from "./castApi.js";
import { spawnSync } from "./proc.js";

export const FINDING_SEVERITIES = ["blocker", "high", "medium", "low", "nit"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];
export type FindingDisposition = "fixed" | "deferred" | "rejected";

export interface Finding {
  severity: FindingSeverity;
  file_path: string;
  line_number?: number;
  line_end?: number;
  content: string;
  disposition?: FindingDisposition;
  owner?: string;
  due_at?: number;
}

const LINE_RE = new RegExp(`^(${FINDING_SEVERITIES.join("|")})\\s+(\\S+?)(?::(\\d+)(?:-(\\d+))?)?\\s+(.+)$`, "i");
const TAIL_RE = /\s+->\s+(fixed|deferred|rejected)((?:\s+(?:owner|due)=\S+)*)\s*$/i;

/** A due date: an ISO day, or a relative window (7d, 2w) from `now`. */
export function parseDue(text: string, now = Date.now()): number | undefined {
  const rel = /^(\d+)([dw])$/i.exec(text);
  if (rel) return now + Number(rel[1]) * (rel[2].toLowerCase() === "w" ? 7 : 1) * 86_400_000;
  const t = Date.parse(text);
  return Number.isNaN(t) ? undefined : t;
}

export function parseFindingLine(line: string, now = Date.now()): Finding | null {
  const m = LINE_RE.exec(line.trim());
  if (!m) return null;
  let content = m[5].trim();
  const finding: Finding = { severity: m[1].toLowerCase() as FindingSeverity, file_path: m[2], content };
  if (m[3]) finding.line_number = Number(m[3]);
  if (m[4]) finding.line_end = Number(m[4]);
  const tail = TAIL_RE.exec(content);
  if (tail) {
    finding.disposition = tail[1].toLowerCase() as FindingDisposition;
    for (const kv of tail[2].trim().split(/\s+/).filter(Boolean)) {
      const [k, val] = kv.split("=", 2);
      if (k === "owner") finding.owner = val;
      if (k === "due") finding.due_at = parseDue(val, now);
    }
    finding.content = content.slice(0, tail.index).trim();
  }
  return finding;
}

/** Split a verdict note into its findings and the free text around them. */
export function parseFindings(note: string | undefined, now = Date.now()): { findings: Finding[]; text: string } {
  const findings: Finding[] = [];
  const text: string[] = [];
  for (const line of (note ?? "").split("\n")) {
    const f = parseFindingLine(line, now);
    if (f) findings.push(f);
    else text.push(line);
  }
  return { findings, text: text.join("\n").trim() };
}

type Post = (route: string, body: Record<string, unknown>) => Promise<unknown>;

/**
 * File the findings a verdict's note holds as review_comments rows, on the task and the change it was given on. The
 * verdict is recorded by then, so a finding that fails is said on its own line and never turns the command into a
 * failure. `post` throws what the server refuses.
 */
export async function fileFindings(post: Post, note: string | undefined, on: { task_id?: string; change_id?: string; run_id?: string; conversation_id?: string; cwd: string }): Promise<{ filed: number; failed: string[] }> {
  const { findings } = parseFindings(note);
  const failed: string[] = [];
  const git_root = findings.length ? String(spawnSync("git", ["-C", on.cwd, "rev-parse", "--show-toplevel"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).stdout ?? "").trim() || on.cwd : on.cwd;
  for (const f of findings) {
    // A server from before it resolved session ids, knew changes, or took the run, files the finding without them.
    const add = (without: ReadonlyArray<"conversation_id" | "change_id" | "run_id">): Promise<unknown> => post("/cli/review/add", {
      git_root, file_path: f.file_path, line_number: f.line_number, line_end: f.line_end, content: `[${f.severity}] ${f.content}`, severity: f.severity, author_kind: "agent",
      ...(on.task_id ? { task_id: on.task_id } : {}), ...(on.change_id && !without.includes("change_id") ? { change_id: on.change_id, ...(on.run_id && !without.includes("run_id") ? { run_id: on.run_id } : {}) } : {}), ...(on.conversation_id && !without.includes("conversation_id") ? { conversation_id: on.conversation_id } : {}),
      disposition: f.disposition, owner: f.owner, due_at: f.due_at,
    }).catch((err: Error) => {
      const field = (["conversation_id", "change_id", "run_id"] as const).find((name) => !without.includes(name) && isOlderBackendRefusal(err, name));
      if (field) return add([...without, field]);
      throw err;
    });
    try {
      await add([]);
    } catch (err) {
      failed.push(`${f.file_path}${f.line_number ? `:${f.line_number}` : ""}: ${(err as Error).message}`);
    }
  }
  return { filed: findings.length - failed.length, failed };
}

/** What `fileFindings` did, in the lines the verdict commands print. */
export function findingLines(r: { filed: number; failed: string[] }, on: string): { said?: string; warned: string[] } {
  const all = r.filed + r.failed.length;
  if (!all) return { warned: [] };
  return { said: `${r.filed}/${all} findings recorded on ${on}`, warned: r.failed.length ? [`verdict recorded; ${r.failed.length} finding${r.failed.length === 1 ? "" : "s"} not filed:`, ...r.failed.map((l) => `  ${l}`)] : [] };
}
