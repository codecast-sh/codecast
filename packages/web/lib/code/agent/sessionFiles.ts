// The files a session touched, read off its loaded transcript, for the editor's
// Session list and the top of quick open: what it edited, what it read, and
// what it named in its messages. Each file sits in the strongest group that
// holds it (edited, then read, then mentioned), most recent first. Pure, no
// React and no CodeMirror, so the Files page and the editor share it.

import { FILE_PATH_SCAN_RE, folderPathContext, mentionFromMatch, resolveMentionPath } from "../../filePathLinks";
import { writtenPaths, type ToolCallLike } from "./attribution";

export type SessionFileKind = "edited" | "read" | "mentioned";

export const SESSION_FILE_KINDS: readonly SessionFileKind[] = ["edited", "read", "mentioned"];

/** How each kind reads in a list: its word and its color class. */
export const SESSION_FILE_LABEL: Record<SessionFileKind, { label: string; color: string }> = {
  edited: { label: "Edited", color: "text-sol-yellow" },
  read: { label: "Read", color: "text-sol-blue" },
  mentioned: { label: "Mentioned", color: "text-sol-text-dim" },
};

export interface SessionFile {
  /** Relative to the vault root. */
  path: string;
  kind: SessionFileKind;
}

export interface SessionFilesMessage {
  role: string;
  content?: string;
  tool_calls?: ToolCallLike[] | null;
}

const READ_TOOL = /^(read|read_file|view|view_file|open_file|notebookread)$/i;
const RANK: Record<SessionFileKind, number> = { edited: 0, read: 1, mentioned: 2 };

function inputObject(call: ToolCallLike): Record<string, unknown> | null {
  let input = call.input;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  return input && typeof input === "object" ? (input as Record<string, unknown>) : null;
}

/** Absolute paths a read tool call opens. */
export function readPaths(call: ToolCallLike): string[] {
  if (!call?.name || !READ_TOOL.test(call.name)) return [];
  const o = inputObject(call);
  if (!o) return [];
  return ["file_path", "filePath", "path", "notebook_path", "target_file"]
    .map((k) => o[k])
    .filter((v): v is string => typeof v === "string" && v.startsWith("/"));
}

/** Paths written in a message's text, resolved against the session's folder. */
export function mentionedPaths(text: string, cwd: string | null | undefined): string[] {
  const ctx = folderPathContext(cwd);
  const out: string[] = [];
  for (const m of text.matchAll(FILE_PATH_SCAN_RE)) {
    const mention = mentionFromMatch(m[0], m[1], m[2], m[3]);
    if (!mention) continue;
    const abs = mention.path.startsWith("/") ? mention.path : resolveMentionPath(mention.path, ctx);
    if (abs) out.push(abs);
  }
  return out;
}

/**
 * The session's files inside `root`, newest first within each group.
 * `isFile` names the vault's files (relative paths), which drops folders,
 * deleted files and paths the scan would not open.
 */
export function sessionFiles(opts: {
  messages: readonly SessionFilesMessage[];
  cwd: string | null | undefined;
  root: string;
  isFile: (relPath: string) => boolean;
}): SessionFile[] {
  const root = opts.root.replace(/\/+$/, "");
  const best = new Map<string, { kind: SessionFileKind; order: number }>();
  let order = 0;
  const add = (abs: string, kind: SessionFileKind) => {
    if (!abs.startsWith(`${root}/`)) return;
    const rel = abs.slice(root.length + 1).replace(/\/+$/, "");
    if (!rel || !opts.isFile(rel)) return;
    const seen = best.get(rel);
    order++;
    if (!seen || RANK[kind] < RANK[seen.kind]) best.set(rel, { kind, order });
    else if (RANK[kind] === RANK[seen.kind]) seen.order = order;
  };
  for (const m of opts.messages) {
    if (m.content && (m.role === "assistant" || m.role === "user")) {
      for (const p of mentionedPaths(m.content, opts.cwd)) add(p, "mentioned");
    }
    if (m.role !== "assistant") continue;
    for (const call of m.tool_calls ?? []) {
      for (const p of writtenPaths(call)) add(p, "edited");
      for (const p of readPaths(call)) add(p, "read");
    }
  }
  return [...best]
    .sort(([, a], [, b]) => RANK[a.kind] - RANK[b.kind] || b.order - a.order)
    .map(([path, { kind }]) => ({ path, kind }));
}
