// Which settings a copied setup file leaves out: the names a project lists in
// `[setup] leave_out` of .codecast/workspace.toml. This is the one place that
// decides, and every way a setup file reaches another tree goes through it:
// new, warm and healed worktrees (copy.ts), the fallback worktree
// (worktreeLegacy.ts), cloud starts (cloud/transfer.ts), moves
// (remote/session-move.ts) and the home mirror (cloud/mirror/push.ts). A sync,
// a snapshot and `cast run` compare or carry files whole, so under a list they
// leave the setup files on each machine (remote/credentialRule.ts,
// cloud/syncScope.ts). leftOut.guard.test.ts holds the map of those ways.
//
// The copy names what it leaves out, never a value. A listed name the file
// does not have changes nothing, and without a list no file is even opened.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseManifest } from "./manifest.js";
import type { WorkspaceManifest } from "./types.js";

const MANIFEST = path.join(".codecast", "workspace.toml");

/** The main checkout of a linked worktree: its list holds on a branch that does not have it yet. */
function mainCheckout(root: string): string | undefined {
  let link: string;
  try { link = fs.readFileSync(path.join(root, ".git"), "utf8"); } catch { return undefined; }
  return /^gitdir: (.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/.exec(link)?.[1];
}

function listedIn(root: string): string[] {
  const file = path.join(root, MANIFEST);
  try {
    return parseManifest(file)?.setup.leaveOut ?? [];
  } catch (err) {
    // A manifest that does not parse is reported where it is used. One that has a list must not read as one without.
    if (/\bleave_out\b/.test(fs.readFileSync(file, "utf8"))) throw err;
    return [];
  }
}

/** The names left out of what is copied from `root`. Throws when a list is there and cannot be read. */
export function leftOutNames(root: string, manifest?: WorkspaceManifest): string[] {
  const main = mainCheckout(root);
  return [...new Set([...(manifest?.setup.leaveOut ?? []), ...listedIn(root), ...(main ? listedIn(main) : [])])];
}

const NOTICE = "Left out of this copy by the project's setup: ";
const NOTICE_END = ". Ask for one by name with cast vault request.";
const NOTICE_RE = /^(?:#|\/\/) Left out of this copy by the project's setup: (.*)\. Ask for one by name with cast vault request\.\r?\n/;

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const assignment = (names: readonly string[]) => new RegExp(`^(\\s*)((?:#|//)\\s*)?(?:export\\s+)?(["']?)(${names.map(escaped).join("|")})\\3\\s*([=:])\\s*(.*)$`);
const ANY_ASSIGNMENT = /^\s*(?:(?:#|\/\/)\s*)?(?:export\s+)?["']?[A-Za-z_][\w.-]*["']?\s*[=:]/;

/** Whether `quote` closes in `text`, past escaped ones. */
function closes(text: string, quote: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\" && quote !== "'") i++;
    else if (text[i] === quote) return true;
  }
  return false;
}

/** The last line of the value that starts at `at`: a quoted or continued value, and a YAML block, run over several. */
function valueEnd(lines: string[], at: number, indent: number, sep: string, value: string): number {
  const quote = /^["'`]/.exec(value)?.[0];
  if (quote) {
    if (closes(value.slice(1), quote)) return at;
    for (let i = at + 1; i < lines.length; i++) if (closes(lines[i]!, quote)) return i;
    // Never closed: everything up to the next setting may be the value.
    let end = at;
    while (end + 1 < lines.length && !ANY_ASSIGNMENT.test(lines[end + 1]!)) end++;
    return end;
  }
  let end = at;
  while (end + 1 < lines.length && /\\\r?$/.test(lines[end]!)) end++;
  if (sep === ":" && (/^[|>]/.test(value) || !value.trim())) {
    while (end + 1 < lines.length && (!lines[end + 1]!.trim() || lines[end + 1]!.search(/\S/) > indent)) end++;
  }
  return end;
}

/** Delete listed keys at any depth of parsed JSON; the names found. */
function dropKeys(node: unknown, names: ReadonlySet<string>, found: Set<string>): void {
  if (!node || typeof node !== "object") return;
  for (const key of Object.keys(node)) {
    if (!Array.isArray(node) && names.has(key)) { found.add(key); delete (node as Record<string, unknown>)[key]; }
    else dropKeys((node as Record<string, unknown>)[key], names, found);
  }
}

/** `bytes` without the listed settings, and which of them it had. The same buffer when it had none. */
export function withoutNames(rel: string, bytes: Buffer, names: readonly string[]): { bytes: Buffer; left: string[] } {
  // The manifest lists the names itself and is git's to carry.
  if (!names.length || rel.split(path.sep).join("/") === ".codecast/workspace.toml" || bytes.includes(0)) return { bytes, left: [] };
  const text = bytes.toString("utf8");
  if (!names.some((n) => text.includes(n))) return { bytes, left: [] };
  const found = new Set<string>();
  if (/^\s*[{[]/.test(text)) {
    let json: unknown;
    try { json = JSON.parse(text); } catch { /* not plain JSON: read by line below */ }
    if (json !== undefined) {
      dropKeys(json, new Set(names), found);
      if (!found.size) return { bytes, left: [] };
      const indent = /^[{[]\r?\n([ \t]+)/.exec(text.trimStart())?.[1] ?? "";
      return { bytes: Buffer.from(JSON.stringify(json, null, indent) + (text.endsWith("\n") ? "\n" : "")), left: [...found] };
    }
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  const re = assignment(names);
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!.replace(/\r$/, ""));
    if (!m) { kept.push(lines[i]!); continue; }
    found.add(m[4]!);
    i = valueEnd(lines, i, m[1]!.length, m[5]!, m[6]!);
  }
  if (!found.size) return { bytes, left: [] };
  const rest = kept.join("\n");
  // A copy of a copy keeps one note, with what each step left out.
  const before = NOTICE_RE.exec(rest)?.[1]?.split(", ") ?? [];
  const mark = /\.(?:jsonc|json5|[cm]?[jt]s)$/.test(rel) ? "//" : "#";
  const note = `${mark} ${NOTICE}${[...new Set([...before, ...found])].join(", ")}${NOTICE_END}\n`;
  return { bytes: Buffer.from(note + rest.replace(NOTICE_RE, "")), left: [...found] };
}

/** `file` as a copy of `rel` may hold it, or null when nothing is left out and the file can be copied as it is. */
export function trimmedCopy(file: string, rel: string, names: readonly string[]): Buffer | null {
  if (!names.length) return null;
  const { bytes, left } = withoutNames(rel, fs.readFileSync(file), names);
  return left.length ? bytes : null;
}

/** Hand `send` the file to carry for `file`: itself, or for as long as `send` runs a trimmed copy of the same name and mode. */
export function sendTrimmed(file: string, rel: string, names: readonly string[], send: (from: string) => void): void {
  const trimmed = trimmedCopy(file, rel, names);
  if (!trimmed) return send(file);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "cast-setup-copy-"));
  try {
    const from = path.join(stage, path.basename(rel));
    fs.writeFileSync(from, trimmed, { mode: fs.statSync(file).mode & 0o777 });
    send(from);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
