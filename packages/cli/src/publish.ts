// `cast publish` — shareable HTML/markdown/bundle artifacts (codecast.sh/a/<slug>).
//
// Registered from index.ts via registerPublishCommand(program, deps). Deps are
// handed in (doctor.ts pattern) because index.ts owns config decryption and
// session detection, and this module must stay importable by tests — index.ts
// runs program.parse() on import, so nothing here may import from it.
//
// Pure, testable logic (flag mapping, bundle selection, table formatting) lives
// in publishCommand.ts; this file owns IO: fs walks, HTTP, Chrome screenshots,
// the fs.watch loop, and output.

import * as fs from "node:fs";
import * as path from "node:path";
import { stdinText } from "./sendBody.js";
import { inlineDecisionKit, usesDecisionKit } from "./decisionKit.js";
import type { Command } from "commander";
import open from "open";
import { c, fmt, icons } from "./colors.js";
import {
  buildAccessPayload,
  bundleSizeError,
  describeAccess,
  filterBundlePaths,
  formatAgeShort,
  formatArtifactTable,
  formatBytes,
  isHtmlPath,
  isMediaPath,
  isMarkdownPath,
  parseExpires,
  pickBundleEntry,
  resolveArtifactTitle,
  resolveMarkdownTitle,
  type AccessFlagValues,
  type ArtifactLsRow,
} from "./publishCommand.js";
import { apiPost, isOlderBackendRefusal, type PublishDeps } from "./castApi.js";
import { sendFiles } from "./publishUpload.js";
export { INLINE_BUDGET_BYTES, pathsToUpload } from "./publishBudget.js";
export { sendFiles, uploadLargeFiles, uploadMedia, uploadMediaFile } from "./publishUpload.js";
import { CAST_PLAYER_GUIDE, describePageAnchor, pageEmbedUrl, pageIsMotion, pageUsesPlayer, parsePageAnchor } from "@codecast/shared/contracts";
import { commandGroup } from "./commandGroupLookup.js";
import { addVerbHelp, type VerbHelpSpec } from "./verbHelp.js";
import { verbTypoNextStep } from "./commandSuggestion.js";
import { runPublishUnwatch, runPublishWatch } from "./publishWatch.js";
import { jsonText, parseKeyValue, readInlinePageData, readPageData, runPublishData, runPublishState, type StateWrite } from "./publishData.js";
import { PAGE_DATA_FILE } from "@codecast/shared/contracts/pageData";
import { captureMotionThumb, renderMotion, splitMotionOutputs, staleRenderNote } from "./publishMotion.js";
import { captureThumb } from "./publishThumb.js";
import { runSetAudience, SET_AUDIENCE_NOTE } from "./publishAudience.js";
import { appInstallLine, declaredApp, localAppIconProblem, parsePageTarget, runPublishApps, runPublishInstall, runPublishUninstall, type GateKeys } from "./publishApps.js";
import type { PageApp } from "@codecast/shared/contracts/pageApp";

const WATCH_DEBOUNCE_MS = 400;

// ── bundle walk ──────────────────────────────────────────────────────────────

/** Every file under dir as sorted relative posix paths, skip rules applied. */
export function walkBundleDir(dir: string): string[] {
  const out: string[] = [];
  const visit = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(relPath);
      else if (entry.isFile()) out.push(relPath);
    }
  };
  visit("");
  return filterBundlePaths(out);
}

// ── publish payload assembly ─────────────────────────────────────────────────

export interface PublishPayload {
  title: string;
  source_path: string;
  kind?: "markdown" | "bundle";
  content?: string;
  /** A bundle's files, or the pictures of a single page (publishPictures.ts), whose `from` lists the addresses each replaces. */
  files?: Array<{ path: string; content_b64?: string; upload_id?: string; media_url?: string; size?: number; from?: string[] }>;
  /** Video and audio files, uploaded to media hosting before the publish. */
  media?: Array<{ path: string; abs: string; size: number }>;
  /** Local path of the html document a thumbnail should render. */
  entryHtmlPath?: string;
  /** The bundle's cast-data.json: the live queries the page reads. */
  data?: unknown;
  /** The entry is a HyperFrames composition (a motion page). */
  motion?: boolean;
  /** Tool output directories a composition's bundle left out (renders/, snapshots/). */
  skipped?: Array<{ dir: string; files: number; bytes: number }>;
}

/** Read the file/dir into the /cli/artifacts/publish payload. Throws with a
 * legible message on anything the user must fix (missing entry, size cap). */
export function buildPublishPayload(absPath: string, titleOverride?: string): PublishPayload {
  const stat = fs.statSync(absPath);
  if (stat.isDirectory()) {
    // cast-data.json declares the page's live queries; it travels as data, not as a served file.
    const data = readPageData(absPath);
    const walked = walkBundleDir(absPath).filter((p) => p !== PAGE_DATA_FILE);
    const entry = pickBundleEntry(walked);
    if (!entry.entry) throw new Error(entry.error);
    const entryHtml = fs.readFileSync(path.join(absPath, entry.entry), "utf-8");
    // A composition directory holds the render and snapshot output of its own
    // tools; none of it belongs on the page.
    const motion = pageIsMotion(entryHtml);
    const { keep: relPaths, skipped } = motion ? splitMotionOutputs(absPath, walked) : { keep: walked, skipped: [] };
    const files: NonNullable<PublishPayload["files"]> = [];
    const media: NonNullable<PublishPayload["media"]> = [];
    const sizes: Array<{ path: string; size: number }> = [];
    for (const rel of relPaths) {
      if (isMediaPath(rel)) {
        const abs = path.join(absPath, rel);
        media.push({ path: rel, abs, size: fs.statSync(abs).size });
        continue;
      }
      let bytes = fs.readFileSync(path.join(absPath, rel));
      if (rel === entry.entry && usesDecisionKit(entryHtml)) bytes = Buffer.from(inlineDecisionKit(entryHtml), "utf-8");
      files.push({ path: rel, content_b64: bytes.toString("base64") });
      sizes.push({ path: rel, size: bytes.byteLength });
    }
    const sizeError = bundleSizeError(sizes);
    if (sizeError) throw new Error(sizeError);
    return {
      title: resolveArtifactTitle(entryHtml, absPath, titleOverride),
      source_path: absPath,
      kind: "bundle",
      files,
      ...(media.length ? { media } : {}),
      ...(data ? { data } : {}),
      ...(motion ? { motion } : {}),
      ...(skipped.length ? { skipped } : {}),
      entryHtmlPath: path.join(absPath, entry.entry),
    };
  }
  const content = fs.readFileSync(absPath, "utf-8");
  if (isMarkdownPath(absPath)) {
    return {
      title: resolveMarkdownTitle(content, absPath, titleOverride),
      source_path: absPath,
      kind: "markdown",
      content,
    };
  }
  if (!isHtmlPath(absPath)) {
    const hint = /\.(png|jpe?g|gif|webp|avif|bmp|svg)$/i.test(absPath)
      ? ` (for an inline-shareable image link, use \`cast image ${path.basename(absPath)}\`)`
      : "";
    throw new Error(`Can't publish ${path.basename(absPath)} — publish an .html or .md file, or a directory bundle${hint}`);
  }
  // A single file declares its live queries and state inline.
  const data = readInlinePageData(content);
  return {
    title: resolveArtifactTitle(content, absPath, titleOverride),
    source_path: absPath,
    // A page built from the decision kit carries the kit inline (decisionKit.ts).
    content: inlineDecisionKit(content),
    ...(data ? { data } : {}),
    entryHtmlPath: absPath,
  };
}

// ── output ───────────────────────────────────────────────────────────────────

function versionLine(result: { version: number; updated?: boolean; unchanged?: boolean }): string {
  if (result.unchanged) return fmt.muted(`unchanged (v${result.version})`);
  return `${fmt.number(`v${result.version}`)} ${icons.arrow} ${result.updated ? "updated" : "published"}`;
}

/** "attached to ct-12 at in_progress" (the-line.md L6), or null when unattached. */
export function describeEvidence(evidence?: { task?: string | null; plan?: string | null; station?: string | null } | null): string | null {
  if (!evidence) return null;
  const target = evidence.task ?? evidence.plan;
  if (!target) return null;
  return `attached to ${target}${evidence.task && evidence.station ? ` at ${evidence.station}` : ""}`;
}

/** The owner's manage link prints once, when the page is first published; a
 *  republish to the same URL leaves it out (`cast publish links <slug>` shows it
 *  again), so the private link is not repeated into every transcript. */
export function showsManageLink(result: { url: string; updated?: boolean; manage_url?: string }): boolean {
  return !!result.manage_url && result.manage_url !== result.url && !result.updated;
}

export function printPublishResult(
  result: { url: string; version: number; updated?: boolean; unchanged?: boolean; manage_url?: string; edit_url?: string | null; evidence?: { task?: string | null; plan?: string | null; station?: string | null }; data?: { workspace: string; queries: number } },
  title: string,
  access?: Record<string, unknown>,
  showsVideo?: boolean,
  app?: PageApp | null,
): void {
  console.log(`${fmt.success(icons.check)} ${fmt.highlight(title)}  ${versionLine(result)}`);
  console.log(`  ${fmt.accent(result.url)}`);
  const attached = describeEvidence(result.evidence);
  if (attached) console.log(`  ${fmt.label("evidence:")} ${attached}`);
  if (showsManageLink(result)) {
    console.log(`  ${fmt.label("manage (owner link, keep private):")} ${result.manage_url}`);
  }
  if (result.edit_url) {
    console.log(`  ${fmt.label("edit:")} ${result.edit_url}`);
  }
  if (access) {
    console.log(`  ${fmt.label("gates:")} ${describeAccess(access)}`);
  }
  if (result.data) {
    console.log(`  ${fmt.label("data:")} ${result.data.queries} live quer${result.data.queries === 1 ? "y" : "ies"} in ${result.data.workspace}; check them with \`cast publish data ${result.url.split("/").pop()}\``);
  }
  if (app) {
    console.log(`  ${fmt.label("app:")} ${appInstallLine(result.url.split("/").pop()!, app)}`);
  }
  if (showsVideo) {
    console.log(`  ${fmt.label("video:")} plays in the cast player; \`cast publish video\` covers chapters and styling it to the page`);
  }
}

// ── option → flag mapping ────────────────────────────────────────────────────

function accessFromOptions(options: {
  password?: string | boolean;
  passwordValue?: string;
  passwordStdin?: boolean;
  emailGate?: boolean;
  expires?: string;
  editMode?: string;
  session?: boolean;
  comments?: boolean;
  public?: boolean;
}): Record<string, unknown> | undefined {
  const flags: AccessFlagValues = {};
  // commander: undefined = untouched, string = --password P, false = --no-password.
  // passwordValue (from --password-stdin) wins: it never touches argv.
  if (options.passwordValue !== undefined) flags.password = options.passwordValue;
  else if (options.password !== undefined) flags.password = options.password as string | false;
  if (options.emailGate !== undefined) flags.emailGate = options.emailGate;
  if (options.expires !== undefined) {
    const parsed = parseExpires(options.expires);
    if ("error" in parsed) {
      console.error(fmt.error(parsed.error));
      process.exit(1);
    }
    flags.expiresMs = parsed.ms;
  }
  if (options.editMode !== undefined) flags.editMode = options.editMode;
  if (options.session !== undefined) flags.session = options.session;
  if (options.comments !== undefined) flags.comments = options.comments;
  const built = buildAccessPayload(flags);
  if (built.error) {
    console.error(fmt.error(built.error));
    process.exit(1);
  }
  // A plain publish leaves a closed page closed; --public opens the one it updates.
  return options.public ? { ...built.payload, card_only: false } : built.payload;
}

/** --password-stdin keeps the secret out of argv (and out of `ps`). */
async function readPasswordStdin(options: PublishOptions): Promise<void> {
  if (!options.passwordStdin) return;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const value = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
  if (!value) {
    console.error(fmt.error("--password-stdin was set but stdin was empty"));
    process.exit(1);
  }
  options.passwordValue = value;
}

// ── subcommand actions ───────────────────────────────────────────────────────

async function runLs(deps: PublishDeps, json: boolean): Promise<void> {
  const result = await apiPost(deps, "/cli/artifacts/list", {}, { read: true });
  const rows: ArtifactLsRow[] = result.artifacts ?? [];
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.truncated) console.error(NEWEST_ONLY(rows.length));
    return;
  }
  for (const line of formatArtifactTable(rows)) console.log(line);
  if (result.truncated) console.log(fmt.muted(`  ${NEWEST_ONLY(rows.length)}`));
}

const NEWEST_ONLY = (shown: number) => `showing only the ${shown} most recently updated pages; cast publish ls --all lists every page`;

/** Every page the account owns, most recently updated first. Throws when any
 * request fails, so a caller never holds a partial list by mistake. */
export async function listEveryPage(deps: PublishDeps, manageUrls: boolean): Promise<ArtifactLsRow[]> {
  const rows: ArtifactLsRow[] = [];
  let cursor: string | null = null;
  try {
    do {
      const result: any = await apiPost(
        deps,
        "/cli/artifacts/list",
        { all: true, ...(cursor ? { cursor } : {}), ...(manageUrls ? { manage_urls: true } : {}) },
        { read: true, exitOnError: false },
      );
      const next = result?.next_cursor;
      // Only a null cursor means the end: an answer without one is not the last page.
      if (!Array.isArray(result?.artifacts) || (next !== null && (typeof next !== "string" || next === cursor))) {
        throw new Error("the server's answer does not say whether more pages follow");
      }
      rows.push(...result.artifacts);
      cursor = next;
    } while (cursor !== null);
  } catch (err) {
    const why = isOlderBackendRefusal(err) ? "this server is older than the CLI and cannot list every page" : err instanceof Error ? err.message : String(err);
    throw new Error(`Could not list every page: ${why} (stopped after ${rows.length})`);
  }
  return rows.sort((a, b) => b.updated_at - a.updated_at);
}

async function runLsAll(deps: PublishDeps, json: boolean, manageUrls: boolean): Promise<void> {
  let rows: ArtifactLsRow[];
  try {
    rows = await listEveryPage(deps, manageUrls);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (json) console.log(JSON.stringify({ complete: false, error }, null, 2));
    console.error(fmt.error(`${error}. No pages were printed.`));
    process.exit(1);
  }
  if (json) {
    console.log(JSON.stringify({ complete: true, count: rows.length, artifacts: rows }, null, 2));
    return;
  }
  for (const line of formatArtifactTable(rows)) console.log(line);
  if (rows.length) console.log(fmt.muted(`  complete: all ${rows.length} of your published pages`));
}

async function runRm(deps: PublishDeps, target: string, json: boolean): Promise<void> {
  const abs = fs.existsSync(target) ? path.resolve(target) : target;
  const result = await apiPost(deps, "/cli/artifacts/delete", { target: abs });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  const deleted = result.deleted;
  console.log(`${fmt.success(icons.check)} Unpublished ${fmt.highlight(deleted?.title ?? target)} ${fmt.muted(`(${deleted?.slug ?? target})`)}`);
}

async function runRollback(deps: PublishDeps, target: string, versionArg: string, json: boolean): Promise<void> {
  const version = parseInt(versionArg, 10);
  if (!Number.isFinite(version) || version < 1) {
    console.error(fmt.error(`Invalid version "${versionArg}" — pass the version number to restore, e.g. 3`));
    process.exit(1);
  }
  const abs = fs.existsSync(target) ? path.resolve(target) : target;
  const result = await apiPost(deps, "/cli/artifacts/rollback", { target: abs, version });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${fmt.success(icons.check)} Rolled back to v${version} — now ${fmt.number(`v${result.version}`)}`);
  console.log(`  ${fmt.accent(result.url)}`);
}

async function runOpen(deps: PublishDeps, target: string, json: boolean): Promise<void> {
  const row = await resolveRow(deps, target);
  if (json) {
    console.log(JSON.stringify(row, null, 2));
    return;
  }
  console.log(row.url);
  await open(row.url).catch(() => {});
}

// ── owner management (no republish needed) ───────────────────────────────────
//
// The manage endpoint authenticates with the artifact's owner_key rather than
// an api_token, because it is also called from the published page itself. The
// CLI holds an api_token, so it resolves the row through the authed list
// endpoint first and reads the owner_key out of the manage_url fragment — the
// same secret, obtained the authorized way. Nothing here needs an extra
// backend surface.

/** Find one of the caller's artifacts by slug, absolute path, or path suffix. */
export async function resolveRow(deps: PublishDeps, target: string): Promise<ArtifactLsRow> {
  // The server resolves the target itself: fetching the whole list to filter
  // here went over Convex's read limit on accounts with thousands of pages.
  const abs = fs.existsSync(target) ? path.resolve(target) : undefined;
  const result = await apiPost(deps, "/cli/artifacts/list", { target, ...(abs ? { path: abs } : {}) }, { read: true });
  const matches: ArtifactLsRow[] = result.artifacts ?? [];
  const total: number = result.matched ?? matches.length;
  if (total > 1) {
    console.error(fmt.error(`"${target}" matches ${total} published pages — use a slug:`));
    for (const m of matches) console.error(`  ${m.slug}  ${m.title}`);
    if (total > matches.length) console.error(fmt.muted(`  … and ${total - matches.length} more`));
    process.exit(1);
  }
  if (!matches.length) {
    const why = result.scan_limited
      ? "only your newest 2000 pages were searched by path suffix; pass the slug or the absolute path"
      : "see cast publish ls";
    console.error(fmt.error(`No published page matches "${target}" — ${why}`));
    process.exit(1);
  }
  return matches[0];
}

function ownerKeyOf(row: ArtifactLsRow): string {
  const key = (row as any).manage_url?.split("#o=")[1];
  if (!key) {
    console.error(fmt.error(`No owner key for ${row.slug} — it may predate managed pages. Republish to mint one.`));
    process.exit(1);
  }
  return key;
}

async function callManage(deps: PublishDeps, row: ArtifactLsRow, payload: Record<string, unknown>): Promise<any> {
  return await apiPost(deps, "/cli/artifacts/manage", { slug: row.slug, owner_key: ownerKeyOf(row), ...payload });
}

/** formatAgeShort takes a duration, not a timestamp — this is the "how long
 * ago was this" wrapper the management views want. */
function ago(timestamp: number | null | undefined): string {
  if (!timestamp) return "—";
  return formatAgeShort(Math.max(0, Date.now() - timestamp));
}

function describeGates(access: any): string {
  const bits: string[] = [];
  if (access.card_only) bits.push("opens only for its decision's team members");
  bits.push(access.has_password ? "password on" : "no password");
  if (access.email_gate) bits.push("email gate on");
  if (access.expires_at) {
    const when = access.expires_at < Date.now() ? "EXPIRED" : `expires ${new Date(access.expires_at).toLocaleString()}`;
    bits.push(when);
  }
  bits.push(`edit: ${access.edit_mode ?? "owner"}`);
  if (access.show_session === false) bits.push("session link hidden");
  if (access.comments_enabled === false) bits.push("comments off");
  return bits.join(" · ");
}

/** Change access/title on an EXISTING artifact without republishing content —
 * the agent-facing counterpart of the in-page manage sheet. */
async function runSet(deps: PublishDeps, target: string, options: PublishOptions & { editMode?: string }, json: boolean): Promise<void> {
  const row = await resolveRow(deps, target);
  const set: Record<string, unknown> = {};
  if (options.passwordValue !== undefined) set.password = options.passwordValue;
  else if (options.password !== undefined) set.password = options.password === false ? null : options.password;
  if (options.emailGate !== undefined) set.email_gate = options.emailGate;
  if (options.editMode !== undefined) set.edit_mode = options.editMode;
  if (options.session !== undefined) set.show_session = options.session;
  if (options.comments !== undefined) set.comments = options.comments;
  if (options.title !== undefined) set.title = options.title;
  if (options.public) set.card_only = false;
  if (options.expires !== undefined) {
    const parsed = parseExpires(options.expires);
    if ("error" in parsed) {
      console.error(fmt.error(parsed.error));
      process.exit(1);
    }
    set.expires_in_ms = parsed.ms;
  }
  if (!Object.keys(set).length) {
    console.error(fmt.error("Nothing to set. Pass one or more of: --password-stdin, --no-password, --email-gate, --no-email-gate, --expires 7d|never, --edit-mode owner|link|team, --no-session, --no-comments, --comments, --public, --team, --title T"));
    process.exit(1);
  }
  const result = await callManage(deps, row, { set });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(`${fmt.success(icons.check)} Updated ${fmt.highlight(row.title)} ${fmt.muted(`(${row.slug})`)}`);
  console.log(`  ${fmt.label("access:")} ${describeGates(result.access ?? {})}`);
  if (result.edit_url) console.log(`  ${fmt.label("edit link (shareable):")} ${result.edit_url}`);
}

async function runVersions(deps: PublishDeps, target: string, json: boolean): Promise<void> {
  const row = await resolveRow(deps, target);
  const result = await callManage(deps, row, {});
  if (json) {
    console.log(JSON.stringify(result.versions ?? [], null, 2));
    return;
  }
  const versions: any[] = result.versions ?? [];
  if (!versions.length) {
    console.log(fmt.muted("No version history yet."));
    return;
  }
  console.log(`${fmt.highlight(row.title)} ${fmt.muted(`(${row.slug})`)}`);
  for (const v of versions) {
    const mark = v.current ? fmt.success(" ← current") : "";
    const who = v.edited_by ? fmt.muted(` by ${v.edited_by}`) : "";
    console.log(`  ${fmt.number(`v${v.version}`)}  ${ago(v.published_at).padStart(4)}  ${formatBytes(v.size).padStart(7)}${who}${mark}`);
  }
  console.log(fmt.muted(`  restore: cast publish rollback ${row.slug} <n>`));
  console.log(fmt.muted(`  compare: ${row.url}?diff=<a>..<b>`));
}

async function runComments(
  deps: PublishDeps,
  target: string,
  opts: { resolveId?: string; resolveAll?: boolean; json: boolean },
): Promise<void> {
  const row = await resolveRow(deps, target);
  if (opts.resolveAll) {
    let panel = await callManage(deps, row, {});
    const open_ = (panel.comments ?? []).filter((c: any) => c.status === "open");
    for (const c of open_) panel = await callManage(deps, row, { resolve_comment_id: c.id });
    if (!opts.json) console.log(`${fmt.success(icons.check)} Resolved ${open_.length} comment${open_.length === 1 ? "" : "s"}`);
    if (opts.json) console.log(JSON.stringify(panel.comments ?? [], null, 2));
    return;
  }
  const result = opts.resolveId
    ? await callManage(deps, row, { resolve_comment_id: opts.resolveId })
    : await callManage(deps, row, {});
  const comments: any[] = result.comments ?? [];
  if (opts.json) {
    console.log(JSON.stringify(comments, null, 2));
    return;
  }
  if (opts.resolveId) console.log(`${fmt.success(icons.check)} Resolved ${opts.resolveId}`);
  const open_ = comments.filter((c) => c.status === "open");
  if (!open_.length) {
    console.log(fmt.muted("No open comments."));
    return;
  }
  console.log(`${fmt.highlight(row.title)} ${fmt.muted(`(${row.slug})`)} — ${open_.length} open`);
  for (const c of open_) {
    const who = c.author_email ? `${c.author_name} <${c.author_email}>` : c.author_name;
    // role: "owner" | "teammate" may steer the agent; anyone else is a viewer.
    const meta = [who, c.role ?? "viewer", `v${c.version}`, ago(c.created_at)];
    if (c.delivered) meta.push("sent to agent");
    else if (c.role) meta.push("not sent to agent");
    console.log(`  ${fmt.accent(c.id)}  ${fmt.muted(meta.join(" · "))}`);
    for (const line of String(c.text).split("\n")) console.log(`    ${line}`);
    const where = describePageAnchor(parsePageAnchor(c.anchor));
    if (where.length) console.log(fmt.muted(`    ↳ ${where.join(", ")}`));
  }
  console.log(fmt.muted(`  resolve: cast publish comments ${row.slug} --resolve <id>  |  --resolve-all`));
}

async function runViewers(deps: PublishDeps, target: string, json: boolean): Promise<void> {
  const row = await resolveRow(deps, target);
  const result = await callManage(deps, row, {});
  const viewers: any[] = result.viewers ?? [];
  if (json) {
    console.log(JSON.stringify({ stats: result.stats, viewers }, null, 2));
    return;
  }
  const stats = result.stats ?? {};
  console.log(`${fmt.highlight(row.title)} ${fmt.muted(`(${row.slug})`)}`);
  console.log(`  ${fmt.label("views:")} ${stats.views ?? 0}${stats.last_viewed_at ? fmt.muted(` · last ${ago(stats.last_viewed_at)}`) : ""}`);
  if (!viewers.length) {
    console.log(fmt.muted("  No identified viewers (email gate off, or nobody has entered an address)."));
    return;
  }
  for (const v of viewers) {
    console.log(`  ${v.email.padEnd(32)} ${fmt.muted(`${v.view_count}x · first ${ago(v.first_seen)} · last ${ago(v.last_seen)}`)}`);
  }
}

async function runLinks(deps: PublishDeps, target: string, json: boolean): Promise<void> {
  const row = await resolveRow(deps, target);
  if (json) {
    console.log(JSON.stringify(row, null, 2));
    return;
  }
  console.log(`${fmt.label("share:")}  ${row.url}`);
  console.log(`${fmt.label("manage:")} ${(row as any).manage_url} ${fmt.muted("(owner link — keep private)")}`);
  if ((row as any).edit_url) console.log(`${fmt.label("edit:")}   ${(row as any).edit_url} ${fmt.muted("(anyone with this can publish versions)")}`);
  console.log(`${fmt.label("source:")} ${row.url}?src=1`);
  console.log(`${fmt.label("live:")}   ${row.url}?live=1 ${fmt.muted("(auto-reloads on new versions)")}`);
}

// ── installed apps ──────────────────────────────────────────────────────────

/** The page an install verb names: a URL or slug as given (with the gate keys a URL carries), else one of your pages by path. */
async function resolveAppTarget(deps: PublishDeps, target: string): Promise<{ slug: string; title?: string; gate: GateKeys }> {
  const named = fs.existsSync(target) ? null : parsePageTarget(target);
  if (named) return named;
  const row = await resolveRow(deps, target);
  return { slug: row.slug, title: row.title, gate: {} };
}

// ── publish + watch ──────────────────────────────────────────────────────────

interface PublishOptions {
  title?: string;
  new?: boolean;
  json?: boolean;
  /** Print only the page URL. */
  url?: boolean;
  watch?: boolean;
  password?: string | boolean;
  passwordStdin?: boolean;
  passwordValue?: string;
  emailGate?: boolean;
  expires?: string;
  editMode?: string;
  session?: boolean;
  comments?: boolean;
  thumb?: boolean;
  open?: boolean;
  /** Open a decision card's page to anyone with its link. */
  public?: boolean;
  /** set: close a decision's page to its team, as a new one is. */
  team?: boolean;
  /** set --team: say what would change and change nothing. */
  dryRun?: boolean;
  /** Evidence (the-line.md L6): the task (ct-N) or plan (pl-N) this page is for. */
  task?: string;
  plan?: string;
  /** Render a HyperFrames composition directory to MP4 before publishing. */
  render?: boolean;
}

/** The /cli/artifacts/publish body: the payload plus the flags of this publish. */
export function publishRequestBody(
  payload: PublishPayload,
  extra: { access?: Record<string, unknown>; sessionRef?: string; forceNew?: boolean; thumbB64?: string; task?: string; plan?: string },
): Record<string, unknown> {
  return {
    title: payload.title,
    source_path: payload.source_path,
    ...(payload.kind ? { kind: payload.kind } : {}),
    ...(payload.content !== undefined ? { content: payload.content } : {}),
    ...(payload.files ? { files: payload.files } : {}),
    ...(payload.data ? { data: payload.data } : {}),
    ...(extra.forceNew ? { force_new: true } : {}),
    ...(extra.access ? { access: extra.access } : {}),
    ...(extra.sessionRef ? { session_ref: extra.sessionRef } : {}),
    ...(extra.thumbB64 ? { thumb_b64: extra.thumbB64 } : {}),
    ...(extra.task ? { task: extra.task } : {}),
    ...(extra.plan ? { plan: extra.plan } : {}),
  };
}

export async function publishOnce(
  deps: PublishDeps,
  absPath: string,
  options: PublishOptions,
  extra: { access?: Record<string, unknown>; sessionRef?: string; withThumb: boolean; forceNew: boolean; exitOnError: boolean },
): Promise<{ result: any; title: string; showsVideo: boolean; skipped: NonNullable<PublishPayload["skipped"]>; app: PageApp | null }> {
  const payload = buildPublishPayload(absPath, options.title);
  const iconProblem = await localAppIconProblem(payload);
  if (iconProblem) throw new Error(iconProblem);
  await sendFiles(deps, payload);
  let thumbB64: string | undefined;
  if (extra.withThumb && options.thumb !== false && payload.entryHtmlPath) {
    thumbB64 = (payload.motion ? await captureMotionThumb(payload.entryHtmlPath) : await captureThumb(payload.entryHtmlPath)) ?? undefined;
  }
  const result = await apiPost(
    deps,
    "/cli/artifacts/publish",
    publishRequestBody(payload, { access: extra.access, sessionRef: extra.sessionRef, forceNew: extra.forceNew, thumbB64, task: options.task, plan: options.plan }),
    { exitOnError: extra.exitOnError },
  );
  const page = payload.content ?? (payload.entryHtmlPath ? fs.readFileSync(payload.entryHtmlPath, "utf-8") : "");
  return { result, title: payload.title, showsVideo: pageUsesPlayer(page), skipped: payload.skipped ?? [], app: declaredApp(payload.data) };
}

const EDGE_WARM_TIMEOUT_MS = 3_000;

/** Ask the edge for a page just published, so the first reader's embed is answered from its copy rather than the
 *  origin. Bounded and silent: a publish never waits long on it or fails for it. A gated page is never held at the
 *  edge, so it is not asked for. */
async function warmEdge(deps: PublishDeps, result: any, access: Record<string, unknown> | undefined): Promise<void> {
  if (!result?.slug || !result.version || result.unchanged) return;
  if (access?.password || access?.email_gate) return;
  const { siteUrl } = deps.getCliEndpoint();
  // Pinned to the version (an embed that knew it), and bare (an embed that started before it knew anything).
  const urls = ["dark", "light"].flatMap((theme) => [pageEmbedUrl(siteUrl, result.slug, theme, "", result.version), pageEmbedUrl(siteUrl, result.slug, theme)]);
  await Promise.all(urls.map((u) => fetch(u, { signal: AbortSignal.timeout(EDGE_WARM_TIMEOUT_MS) }).then((r) => r.arrayBuffer(), () => undefined).catch(() => undefined)));
}

async function runPublish(deps: PublishDeps, target: string, options: PublishOptions): Promise<void> {
  const absPath = path.resolve(target);
  if (!fs.existsSync(absPath)) {
    // A bare word that is not on disk and sits near a verb is a typo of the verb.
    const next = /^[a-z]+$/.test(target) ? verbTypoNextStep(["publish"], PUBLISH_VERBS, target) : null;
    console.error(fmt.error(next ? `No file "${target}" and no subcommand by that name. ${next}` : `No such file or directory: ${target}`));
    process.exit(1);
  }
  const access = accessFromOptions(options);
  const sessionRef = deps.detectCurrentSessionId() ?? undefined;
  const isDir = fs.statSync(absPath).isDirectory();

  if (options.render) {
    if (!isDir) {
      console.error(fmt.error("--render publishes a directory: put the composition in its own folder as index.html"));
      process.exit(1);
    }
    try {
      process.stderr.write(fmt.muted("rendering MP4 (hyperframes render)…\n"));
      const manifest = renderMotion(absPath, walkBundleDir(absPath));
      process.stderr.write(fmt.muted(`rendered ${manifest.mp4} (${formatBytes(manifest.bytes)})\n`));
    } catch (err) {
      console.error(fmt.error(err instanceof Error ? err.message : String(err)));
      process.exit(1);
    }
  } else if (isDir) {
    const note = staleRenderNote(absPath, walkBundleDir(absPath));
    if (note) process.stderr.write(fmt.muted(`note: ${note}\n`));
  }

  let result: any;
  let title: string;
  let showsVideo = false;
  let app: PageApp | null = null;
  try {
    let skipped: NonNullable<PublishPayload["skipped"]>;
    ({ result, title, showsVideo, skipped, app } = await publishOnce(deps, absPath, options, {
      access,
      sessionRef,
      withThumb: true,
      forceNew: !!options.new,
      exitOnError: false,
    }));
    for (const s of skipped) {
      process.stderr.write(fmt.muted(`left out ${s.dir} (${s.files} file${s.files === 1 ? "" : "s"}, ${formatBytes(s.bytes)}): HyperFrames output, not part of the page\n`));
    }
  } catch (err) {
    console.error(fmt.error(err instanceof Error ? err.message : String(err)));
    process.exit(1);
  }

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (options.url) {
    console.log(result.url);
  } else {
    printPublishResult(result, title, access, showsVideo, app);
    if (options.public && !result.updated) console.log(fmt.muted("  This is a new page. Any closed page that another session's decision made from the same file stays closed; to open one: cast publish set <its slug> --public"));
  }
  await warmEdge(deps, result, access);
  if (options.open && result?.url) await open(result.url).catch(() => {});
  if (!options.watch) return;

  // ── watch loop: debounce fs events, republish, print version bumps ────────
  console.log(fmt.muted(`\nwatching ${target} — Ctrl+C to stop`));
  console.log(fmt.muted(`live view: ${result.url}?live=1`));

  let timer: ReturnType<typeof setTimeout> | null = null;
  let publishing = false;
  let dirty = false;

  const republish = async () => {
    if (publishing) {
      dirty = true;
      return;
    }
    publishing = true;
    try {
      // Access flags applied on the first publish; watch republishes content only.
      // Thumbnails are also first-publish-only so the loop stays fast.
      const { result: r } = await publishOnce(deps, absPath, options, {
        sessionRef,
        withThumb: false,
        forceNew: false,
        exitOnError: false,
      });
      console.log(`  ${new Date().toLocaleTimeString()}  ${versionLine(r)}`);
    } catch (err) {
      console.error(`  ${fmt.error(err instanceof Error ? err.message : String(err))}`);
    } finally {
      publishing = false;
      if (dirty) {
        dirty = false;
        void republish();
      }
    }
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void republish(), WATCH_DEBOUNCE_MS);
  };

  // Watch the parent dir for single files (editors rename-replace on save,
  // which kills a direct file watch); recursive watch for bundles.
  const watcher = isDir
    ? fs.watch(absPath, { recursive: true }, () => schedule())
    : fs.watch(path.dirname(absPath), (_event, filename) => {
        if (!filename || filename === path.basename(absPath)) schedule();
      });

  await new Promise<void>((resolve) => {
    process.on("SIGINT", () => {
      watcher.close();
      console.log(fmt.muted("\nstopped"));
      resolve();
    });
  });
}

// ── registration ─────────────────────────────────────────────────────────────

const PUBLISH_VERBS = ["ls", "rm", "rollback", "open", "versions", "comments", "viewers", "links", "set", "data", "state", "watch", "unwatch", "video", "install", "uninstall", "apps"];
const PUBLISH_USAGE = "Usage: cast publish <file.html|file.md|dir> [--title T] [--task ct-N]; or a subcommand: ls | rm | rollback | open | versions | comments | viewers | links | set | data | state | watch | unwatch | video | install | uninstall | apps (each takes <slug|path>; cast publish --help)";

const GATE_FLAGS = ["--password", "--password-stdin", "--no-password", "--email-gate", "--no-email-gate", "--expires", "--edit-mode", "--session", "--no-session", "--comments", "--no-comments"];

/** What `cast publish <verb> --help` prints: each verb's usage and only the flags it reads. */
export const PUBLISH_VERB_HELP: Record<string, VerbHelpSpec> = {
  ls: {
    usage: "cast publish ls [--all [--manage-urls]] [--json]",
    summary: "Your 200 most recently updated pages, or every page with --all",
    flags: ["--all", "--manage-urls", "--json"],
    note: "--all prints the whole list and says it is complete, or prints no pages and exits 1. Its --json rows carry owner and gate, and no comment counts.",
  },
  rm: { usage: "cast publish rm <slug|path> [--json]", summary: "Unpublish a page: its URL stops answering", flags: ["--json"] },
  rollback: { usage: "cast publish rollback <slug|path> <version> [--json]", summary: "Publish an earlier version again as the newest one", flags: ["--json"] },
  open: { usage: "cast publish open <slug|path> [--json]", summary: "Print a page's URL (--json for its whole row)", flags: ["--json"] },
  versions: { usage: "cast publish versions <slug|path> [--json]", summary: "A page's version history, with how to restore and compare", flags: ["--json"] },
  comments: { usage: "cast publish comments <slug|path> [--resolve <id> | --resolve-all] [--json]", summary: "Viewer comments on a page; revise, republish, then resolve them", flags: ["--resolve", "--resolve-all", "--json"] },
  viewers: { usage: "cast publish viewers <slug|path> [--json]", summary: "How often a page was viewed, and by which addresses behind an email gate", flags: ["--json"] },
  links: { usage: "cast publish links <slug|path> [--json]", summary: "A page's share, manage (owner, keep private), edit, source and live links", flags: ["--json"] },
  set: { usage: "cast publish set <slug|path> [gates]", summary: "Change a page's gates and settings without republishing", flags: [...GATE_FLAGS, "--team", "--dry-run", "--public", "--json"], note: SET_AUDIENCE_NOTE },
  data: { usage: "cast publish data <slug|path> [query-id] [--refresh] [--json]", summary: "A page's live queries and their latest rows", flags: ["--refresh", "--json"] },
  state: {
    usage: "cast publish state <slug|path> [collection] [--set key=<json> | --insert <json> | --patch key=<json> | --delete key | --clear] [--json]",
    summary: "A page's state collections, their rows and who watches them; one write first when a write flag is given (as your account would in the app, stamped with this session)",
    flags: ["--set", "--insert", "--patch", "--delete", "--clear", "--json"],
  },
  watch: {
    usage: "cast publish watch <slug|url|path> [collection...] [--prompt <text>] [--spawn]",
    summary: "Wake this session when people change the page's state: each burst of writes is one turn listing what changed",
    flags: ["--prompt", "--spawn"],
    note: "An event trigger (cast trigger ls shows it). --prompt replaces the default brief; --spawn runs each wake in a fresh session instead.",
  },
  unwatch: { usage: "cast publish unwatch <slug|url|path> [--all]", summary: "Stop this session's watch of a page (--all: every watch of yours on it)", flags: ["--all"] },
  install: {
    usage: "cast publish install <slug|url|path> [--json]",
    summary: "Open Codecast's install sheet for a page on this computer, where the person picks its permissions and confirms",
    flags: ["--json"],
    note: "The CLI never installs or grants anything. A URL's gate keys (?k=, ?e=, ?m=) go along; your own pages need none.",
  },
  uninstall: { usage: "cast publish uninstall <slug|url|path> [--json]", summary: "Open Codecast's confirm to uninstall a page installed as an app; it stays until the person confirms", flags: ["--json"] },
  apps: { usage: "cast publish apps [--json]", summary: "The pages installed as apps on this computer, with the version and permissions each was granted", flags: ["--json"] },
  video: { usage: "cast publish video", summary: "How a page plays video in the cast player: chapters, styling, and hosting", note: "Run it bare to print the guide. A page with a <video> or <cast-player> publishes like any other." },
};

export function registerPublishCommand(program: Command, deps: PublishDeps): void {
  addVerbHelp(program.command("publish"), PUBLISH_VERB_HELP)
    .description(commandGroup("publish").description)
    .argument("[target]", "file.html, file.md, or a directory; or a subcommand: ls | rm | rollback | open | versions | comments | viewers | links | set | data | state | watch | unwatch | video | install | uninstall | apps")
    .argument("[args...]", "subcommand arguments")
    .option("--title <title>", stdinText("Override the page title (default: <title> tag / first heading / filename)"))
    .option("--new", "Publish under a fresh URL even if this path was published before")
    .option("--json", "Emit the raw JSON response")
    .option("--url", "Print only the page URL, one line (for scripts and $(...))")
    .option("--watch", "Keep watching the file/directory and republish on change")
    .option("--password <password>", "Require a password to view (visible in ps; prefer --password-stdin)")
    .option("--password-stdin", "Read the view password from stdin (keeps it out of the process list)")
    .option("--no-password", "Clear the password gate")
    .option("--email-gate", "Require an email address to view")
    .option("--no-email-gate", "Clear the email gate")
    .option("--expires <duration>", "Expire the link after a duration (30m, 24h, 7d) or never")
    .option("--edit-mode <mode>", "Who can edit in the browser: owner | link | team")
    .option("--session", "Show the link to the publishing session on the page (default)")
    .option("--no-session", "Hide the publishing-session link from the page")
    .option("--comments", "Let viewers discuss the page (default)")
    .option("--no-comments", "Turn off the viewer discussion")
    .option("--public", "Open a decision card's page to anyone who has its link, signed in or not")
    .option("--team", "set: close a decision's page to the people a new one opens for: you, its decision's team and whoever may read the decision")
    .option("--dry-run", "set --team: list what would change and change nothing")
    .option("--no-thumb", "Skip the headless-Chrome thumbnail screenshot")
    .option("--task <ct-N>", "Attach the page to a task as evidence at its current station (default: the session's active task)")
    .option("--plan <pl-N>", "Attach the page to a plan")
    .option("--open", "Open the published URL in the browser")
    .option("--render", "Render a HyperFrames composition directory to MP4 and offer it on the page (slow; only when an MP4 is wanted)")
    .option("--resolve <id>", "comments: mark one comment resolved")
    .option("--resolve-all", "comments: mark every open comment resolved")
    .option("--refresh", "data: run the page's queries now and wait for the rows")
    .option("--set <key=json>", "state: write one row's whole value")
    .option("--insert <json>", "state: add a row under a fresh key")
    .option("--patch <key=json>", "state: merge an object into a row")
    .option("--delete <key>", "state: delete one row")
    .option("--clear", "state: delete every row of the collection")
    .option("--prompt <text>", stdinText("watch: the brief each wake starts with (default: answer on the page)"))
    .option("--spawn", "watch: run each wake in a fresh session instead of this one")
    .option("--manage-urls", "ls --all --json: include each page's manage and edit links (whoever holds one can change the page)")
    .option("--all", "ls: every page you own, not only the newest 200; unwatch: stop every watch of yours on the page, not only this session's")
    .action(async (target: string | undefined, args: string[], options: PublishOptions) => {
      const json = !!options.json;
      if (!target) {
        console.error(fmt.error(PUBLISH_USAGE));
        process.exit(1);
      }
      // Anywhere else these would be dropped without a word, and a dry run would be the real thing.
      const settingAudience = target === "set" && !fs.existsSync(target) && (options.team || (options.public && args[0] === "-"));
      if ((options.team || options.dryRun) && !settingAudience) {
        console.error(fmt.error("--team and --dry-run go with: cast publish set <page> --team [--dry-run]. Nothing was changed."));
        process.exit(1);
      }
      if (target === "ls") {
        const o = options as { all?: boolean; manageUrls?: boolean };
        return o.all ? runLsAll(deps, json, !!o.manageUrls) : runLs(deps, json);
      }
      if (target === "video" && !fs.existsSync(target)) return void console.log(CAST_PLAYER_GUIDE);
      if (target === "apps" && !fs.existsSync(target)) return runPublishApps(deps.getCliEndpoint().siteUrl, json);
      if ((target === "install" || target === "uninstall") && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error(`Usage: ${PUBLISH_VERB_HELP[target].usage}`));
          process.exit(1);
        }
        const page = await resolveAppTarget(deps, args[0]);
        const { siteUrl } = deps.getCliEndpoint();
        if (target === "install") return runPublishInstall(page, siteUrl, json);
        return runPublishUninstall(page.slug, siteUrl, json);
      }
      if (target === "rm") {
        if (!args[0]) {
          console.error(fmt.error("Usage: cast publish rm <slug|path>"));
          process.exit(1);
        }
        return runRm(deps, args[0], json);
      }
      if (target === "rollback") {
        if (!args[0] || !args[1]) {
          console.error(fmt.error("Usage: cast publish rollback <slug|path> <version>"));
          process.exit(1);
        }
        return runRollback(deps, args[0], args[1], json);
      }
      // Management subcommands. Each is shadowed by a real file/dir of the
      // same name, so `cast publish set` still publishes ./set if it exists.
      const MANAGEMENT = ["versions", "comments", "viewers", "links", "set"];
      if (MANAGEMENT.includes(target) && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error(`Usage: cast publish ${target} <slug|path>`));
          process.exit(1);
        }
        const sub = args[0];
        if (target === "versions") return runVersions(deps, sub, json);
        if (target === "viewers") return runViewers(deps, sub, json);
        if (target === "links") return runLinks(deps, sub, json);
        if (target === "comments") {
          const o = options as PublishOptions & { resolve?: string; resolveAll?: boolean };
          return runComments(deps, sub, { resolveId: o.resolve, resolveAll: !!o.resolveAll, json });
        }
        if (settingAudience) {
          const others = [options.title, options.password, options.passwordStdin, options.emailGate, options.expires, options.editMode, options.session, options.comments, options.new, options.task, options.plan];
          if (args.length > 1) {
            console.error(fmt.error("One page at a time, or a list on stdin: cast publish set - --team. Nothing was changed."));
            process.exit(1);
          }
          if (others.some((x) => x !== undefined)) {
            console.error(fmt.error(`${options.team ? "--team" : "set - --public"} changes who a page opens for and nothing else. Set the other flags in a call of their own. Nothing was changed.`));
            process.exit(1);
          }
          return runSetAudience(deps, sub, async (page) => (await resolveAppTarget(deps, page)).slug, { ...options, json });
        }
        await readPasswordStdin(options);
        return runSet(deps, sub, options, json);
      }
      if (target === "data" && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error("Usage: cast publish data <slug|path> [query-id] [--refresh] [--json]"));
          process.exit(1);
        }
        return runPublishData(deps, args[0], args[1], { refresh: !!(options as { refresh?: boolean }).refresh, json });
      }
      if (target === "state" && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error(`Usage: ${PUBLISH_VERB_HELP.state.usage}`));
          process.exit(1);
        }
        const o = options as { set?: string; insert?: string; patch?: string; delete?: string; clear?: boolean };
        const given = [o.set, o.insert, o.patch, o.delete, o.clear].filter((x) => x !== undefined && x !== false);
        if (given.length > 1) {
          console.error(fmt.error("One write at a time: --set, --insert, --patch, --delete or --clear"));
          process.exit(1);
        }
        let write: StateWrite | null = null;
        try {
          if (o.set) write = { op: "set", ...parseKeyValue(o.set, "--set") };
          else if (o.patch) write = { op: "patch", ...parseKeyValue(o.patch, "--patch") };
          else if (o.insert) write = { op: "insert", value_json: jsonText(o.insert, "--insert") };
          else if (o.delete) write = { op: "delete", key: o.delete };
          else if (o.clear) write = { op: "clear" };
        } catch (e) {
          console.error(fmt.error(e instanceof Error ? e.message : String(e)));
          process.exit(1);
        }
        if (write && !args[1]) {
          console.error(fmt.error("A write names its collection: cast publish state <slug|path> <collection> --set key=<json>"));
          process.exit(1);
        }
        return runPublishState(deps, args[0], args[1], write, { json });
      }
      if ((target === "watch" || target === "unwatch") && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error(`Usage: ${PUBLISH_VERB_HELP[target].usage}`));
          process.exit(1);
        }
        const page = fs.existsSync(args[0]) ? path.resolve(args[0]) : args[0];
        const o = options as { prompt?: string; spawn?: boolean; all?: boolean };
        if (target === "watch") return runPublishWatch(program, deps, page, args.slice(1), { prompt: o.prompt, spawn: o.spawn });
        return runPublishUnwatch(program, deps, page, { all: o.all });
      }
      if (target === "open" && !fs.existsSync(target)) {
        if (!args[0]) {
          console.error(fmt.error("Usage: cast publish open <slug|path>"));
          process.exit(1);
        }
        return runOpen(deps, args[0], json);
      }
      await readPasswordStdin(options);
      return runPublish(deps, target, options);
    });
}

// The publish surface still owns these for callers that reach for them here;
// the implementations moved to castApi.ts when the CLI's command groups were
// split so the fast path stops loading the publish graph (ct-49546).
export type { PublishDeps } from "./castApi.js";
