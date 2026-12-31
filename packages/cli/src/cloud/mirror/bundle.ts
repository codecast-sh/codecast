/**
 * The wire format of a home mirror push — one bundle over ssh stdin:
 *
 *   CASTMIRROR2\n  u32be(header length)  <JSON header>  <unique bodies, first-reference order>
 *
 * Version 2 stores each SHA/size body once. Every logical path, mode, kind
 * and body SHA remains in the content hash; reporting does not change it.
 * Version 1 remains readable with its original per-path bodies and hash.
 *
 * The parser rejects a truncated stream, a bad magic, another version, an
 * unsafe path, a size or sha mismatch — before a single byte is applied.
 */

import { createHash } from "node:crypto";
import { assertClaudeMcpProjection, MIRROR_KINDS, type MirrorKind } from "./transform.js";

export const MIRROR_MAGIC = "CASTMIRROR2\n";
export const MIRROR_VERSION = 2;
const LEGACY_MAGIC = "CASTMIRROR1\n";
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
export const MAX_MIRROR_BODY_BYTES = 256 * 1024 * 1024;
export const MAX_MIRROR_EXPANDED_BYTES = 1024 * 1024 * 1024;

export interface BundleFileMeta {
  path: string;
  kind: MirrorKind;
  mode: "0600" | "0700";
  size: number;
  sha256: string;
}

export interface BundleSource {
  device_id: string;
  user_id: string;
  home: string;
  platform: string;
  cast_version: string;
}

export interface BundleHeader {
  version: 1 | 2;
  source: BundleSource;
  target_home: string;
  files: BundleFileMeta[];
  managed_roots: string[];
  take_over: boolean;
  skipped: Array<{ path: string; reason: string }>;
  scrubbed: string[];
  excludes_applied: string[];
  project_roots?: string[];
  unmanaged_roots?: string[];
  /** Targets of projects whose folder is gone from the laptop: the host keeps their files and their stamp entries (heldProjects.ts). */
  held_projects?: string[];
  /** The project targets that name each file outside their own root. */
  named_by?: Record<string, string[]>;
  /** The laptop's codecast feature switches (see featureSwitches in features.ts): the host installs the same sections, skills and hooks. */
  features?: Record<string, boolean | string>;
  /** Host-edited files the laptop has already taken in (memoryBack.ts), at the host version it saw: replaced, not kept as conflicts. */
  reconciled?: Array<{ path: string; sha: string }>;
}

export interface BundleInput {
  path: string;
  kind: MirrorKind;
  mode: "0600" | "0700";
  bytes: Buffer;
}

export interface BuildMeta {
  source: BundleSource;
  target_home: string;
  managed_roots: string[];
  take_over?: boolean;
  skipped?: Array<{ path: string; reason: string }>;
  scrubbed?: string[];
  excludes_applied?: string[];
  project_roots?: string[];
  unmanaged_roots?: string[];
  /** Targets of projects whose folder is gone from the laptop: the host keeps their files and their stamp entries (heldProjects.ts). */
  held_projects?: string[];
  /** The project targets that name each file outside their own root. */
  named_by?: Record<string, string[]>;
  features?: Record<string, boolean | string>;
  reconciled?: Array<{ path: string; sha: string }>;
}

export interface BuiltBundle {
  bytes: Buffer;
  hash: string;
  header: BundleHeader;
}

export interface ParsedFile extends BundleFileMeta {
  bytes: Buffer;
}

export interface ParsedBundle {
  header: BundleHeader;
  files: ParsedFile[];
  hash: string;
}

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function sortByPath<T extends { path: string }>(list: T[]): T[] {
  return [...list].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The content hash of a header + bodies (bodies in sorted-path order). */
export function bundleHash(header: BundleHeader, bodies: Map<string, Buffer>): string {
  const h = createHash("sha256");
  const files = sortByPath(header.files);
  h.update(JSON.stringify({
    version: header.version,
    source: { device_id: header.source.device_id, user_id: header.source.user_id, home: header.source.home, platform: header.source.platform },
    target_home: header.target_home,
    files: files.map((f) => ({ path: f.path, kind: f.kind, mode: f.mode, size: f.size, sha256: f.sha256 })),
    managed_roots: [...header.managed_roots].sort(),
    ...(header.project_roots?.length ? { project_roots: [...header.project_roots].sort() } : {}),
    ...(header.unmanaged_roots?.length ? { unmanaged_roots: [...header.unmanaged_roots].sort() } : {}),
    ...(header.features && Object.keys(header.features).length ? { features: Object.entries(header.features).sort(([a], [b]) => (a < b ? -1 : 1)) } : {}),
  }));
  for (const f of header.version === 1 ? files : []) {
    h.update("\0");
    h.update(bodies.get(f.path) ?? Buffer.alloc(0));
  }
  return h.digest("hex");
}

export function buildMirrorBundle(entries: BundleInput[], meta: BuildMeta): BuiltBundle {
  if (entries.reduce((n, e) => n + e.bytes.length, 0) > MAX_MIRROR_EXPANDED_BYTES) throw new Error("mirror bundle exceeds 1 GiB expanded write limit");
  const sorted = sortByPath(entries);
  const seen = new Set<string>();
  for (const e of sorted) {
    assertSafePath(e.path);
    assertMirrorFileContent(e);
    if (seen.has(e.path)) throw new Error(`duplicate mirror path ${e.path}`);
    seen.add(e.path);
  }
  const unique = new Map<string, Buffer>();
  let uniqueSize = 0;
  const files = sorted.map((e) => {
    const hash = sha256(e.bytes);
    const prior = unique.get(hash);
    if (prior && !prior.equals(e.bytes)) throw new Error("mirror body SHA collision or size mismatch");
    if (!prior) { unique.set(hash, e.bytes); uniqueSize += e.bytes.length; }
    return { path: e.path, kind: e.kind, mode: e.mode, size: e.bytes.length, sha256: hash };
  });
  if (uniqueSize > MAX_MIRROR_BODY_BYTES) throw new Error("mirror bundle exceeds 256 MiB unique body limit");
  const header: BundleHeader = {
    version: MIRROR_VERSION,
    source: meta.source,
    target_home: meta.target_home,
    files,
    managed_roots: [...meta.managed_roots],
    take_over: meta.take_over ?? false,
    skipped: meta.skipped ?? [],
    scrubbed: meta.scrubbed ?? [],
    excludes_applied: meta.excludes_applied ?? [],
    ...(meta.project_roots?.length ? { project_roots: meta.project_roots } : {}),
    ...(meta.unmanaged_roots?.length ? { unmanaged_roots: meta.unmanaged_roots } : {}),
    ...(meta.held_projects?.length ? { held_projects: meta.held_projects } : {}),
    ...(meta.named_by ? { named_by: meta.named_by } : {}),
    ...(meta.features && Object.keys(meta.features).length ? { features: meta.features } : {}),
    ...(meta.reconciled?.length ? { reconciled: meta.reconciled } : {}),
  };
  const headerBytes = Buffer.from(JSON.stringify(header), "utf-8");
  if (headerBytes.length > MAX_HEADER_BYTES) throw new Error("mirror bundle header length out of range");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(headerBytes.length, 0);
  const bytes = Buffer.concat([Buffer.from(MIRROR_MAGIC), len, headerBytes, ...unique.values()]);
  const bodies = new Map(sorted.map((e) => [e.path, e.bytes]));
  return { bytes, hash: bundleHash(header, bodies), header };
}

/** A relative posix path with no `.`/`..`/`.git` segment, no control chars, no backslash. */
export function assertSafePath(p: string): void {
  if (typeof p !== "string" || !p || p.startsWith("/") || /[\\:\x00-\x1f\x7f]/.test(p)
    || p.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.toLowerCase() === ".git")) {
    throw new Error(`unsafe mirror path: ${JSON.stringify(String(p).slice(0, 80))}`);
  }
}

export function assertMirrorFileContent(file: Pick<BundleInput, "path" | "kind" | "bytes">): void {
  if (file.path === ".claude.json" && file.kind !== "claude-mcp") throw new Error(".claude.json requires a selective claude-mcp projection");
  if (file.kind === "claude-mcp") {
    if (file.path !== ".claude.json") throw new Error("claude-mcp requires the .claude.json destination");
    assertClaudeMcpProjection(JSON.parse(file.bytes.toString("utf8")));
  }
}

async function readAll(input: Buffer | AsyncIterable<Buffer | string>): Promise<Buffer> {
  const max = MAX_HEADER_BYTES + MAX_MIRROR_BODY_BYTES + Buffer.byteLength(MIRROR_MAGIC) + 4;
  if (Buffer.isBuffer(input)) {
    if (input.length > max) throw new Error("mirror bundle exceeds receive limit");
    return input;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    size += bytes.length;
    if (size > max) throw new Error("mirror bundle exceeds receive limit");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

/** Parse and validate a bundle. Throws on anything malformed; applies nothing. */
export async function parseMirrorBundle(input: Buffer | AsyncIterable<Buffer | string>): Promise<ParsedBundle> {
  const bytes = await readAll(input);
  const magic = Buffer.from(MIRROR_MAGIC);
  const prefix = bytes.subarray(0, magic.length).toString();
  if (bytes.length < magic.length + 4 || (prefix !== MIRROR_MAGIC && prefix !== LEGACY_MAGIC)) {
    throw new Error("not a mirror bundle (bad magic)");
  }
  const headerLen = bytes.readUInt32BE(magic.length);
  if (headerLen <= 0 || headerLen > MAX_HEADER_BYTES) throw new Error("mirror bundle header length out of range");
  const headerStart = magic.length + 4;
  if (bytes.length < headerStart + headerLen) throw new Error("truncated mirror bundle (header)");
  let header: BundleHeader;
  try {
    header = JSON.parse(bytes.subarray(headerStart, headerStart + headerLen).toString("utf-8"));
  } catch {
    throw new Error("mirror bundle header is not JSON");
  }
  if (!header || typeof header !== "object" || ![1, 2].includes(header.version) || (header.version === 1 ? LEGACY_MAGIC : MIRROR_MAGIC) !== prefix) {
    throw new Error(`unsupported mirror bundle version ${(header as { version?: unknown })?.version ?? "?"}`);
  }
  if (!header.source || typeof header.source !== "object" || typeof header.target_home !== "string" || !Array.isArray(header.files)) {
    throw new Error("mirror bundle header is malformed");
  }
  header.managed_roots = Array.isArray(header.managed_roots) ? header.managed_roots.filter((r) => typeof r === "string") : [];
  header.take_over = header.take_over === true;
  header.skipped = Array.isArray(header.skipped) ? header.skipped : [];
  header.scrubbed = Array.isArray(header.scrubbed) ? header.scrubbed : [];
  header.excludes_applied = Array.isArray(header.excludes_applied) ? header.excludes_applied : [];
  for (const root of header.managed_roots) assertSafePath(root);
  if (header.project_roots !== undefined) {
    if (!Array.isArray(header.project_roots)) throw new Error("invalid project roots");
    for (const root of header.project_roots) assertSafePath(root);
  }
  if (header.unmanaged_roots !== undefined) {
    if (!Array.isArray(header.unmanaged_roots)) throw new Error("invalid unmanaged roots");
    for (const root of header.unmanaged_roots) assertSafePath(root);
  }
  if (header.held_projects !== undefined) {
    if (!Array.isArray(header.held_projects)) throw new Error("invalid held projects");
    for (const root of header.held_projects) assertSafePath(root);
  }
  if (header.named_by !== undefined && (!header.named_by || typeof header.named_by !== "object" || Object.values(header.named_by).some((roots) => !Array.isArray(roots)))) throw new Error("invalid file names by project");
  if (bytes.length - headerStart - headerLen > MAX_MIRROR_BODY_BYTES) throw new Error("mirror bundle exceeds 256 MiB body limit");

  const seen = new Set<string>();
  let offset = headerStart + headerLen;
  let expandedSize = 0;
  const unique = new Map<string, Buffer>();
  const files: ParsedFile[] = [];
  for (const f of header.files) {
    if (!f || typeof f !== "object") throw new Error("mirror bundle file entry is malformed");
    assertSafePath(f.path);
    if (seen.has(f.path)) throw new Error(`duplicate mirror path ${f.path}`);
    seen.add(f.path);
    if (!MIRROR_KINDS.includes(f.kind)) throw new Error(`unknown mirror kind ${JSON.stringify(f.kind)} for ${f.path}`);
    if (f.mode !== "0600" && f.mode !== "0700") throw new Error(`bad mode for ${f.path}`);
    if (!Number.isSafeInteger(f.size) || f.size < 0) throw new Error(`bad size for ${f.path}`);
    expandedSize += f.size;
    if (expandedSize > MAX_MIRROR_EXPANDED_BYTES) throw new Error("mirror bundle exceeds 1 GiB expanded write limit");
    if (typeof f.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`bad sha256 for ${f.path}`);
    let body = header.version === 2 ? unique.get(f.sha256) : undefined;
    if (body) {
      if (body.length !== f.size) throw new Error(`duplicate SHA body size mismatch for ${f.path}`);
    } else {
      if (offset + f.size > bytes.length) throw new Error(`truncated mirror bundle (${f.path})`);
      body = bytes.subarray(offset, offset + f.size);
      offset += f.size;
      if (sha256(body) !== f.sha256) throw new Error(`sha256 mismatch for ${f.path}`);
      unique.set(f.sha256, body);
    }
    const file = { ...f, bytes: body };
    assertMirrorFileContent(file);
    files.push(file);
  }
  if (offset !== bytes.length) throw new Error("mirror bundle has trailing bytes");
  const hash = bundleHash(header, new Map(files.map((f) => [f.path, f.bytes])));
  return { header, files, hash };
}
