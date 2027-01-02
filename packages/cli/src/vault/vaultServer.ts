// The /vault/* routes on the daemon's loopback bridge — the channel the browser
// reads and writes a local markdown vault through. Mounted beside /term/* on the
// same server and behind the same envelope (the daemon's persisted loopback
// bearer token, origin allowlist, CORS + Private Network Access headers),
// because a route here can read and write the user's disk: it must never
// authenticate differently from the one that spawns shells.
//
// Every path the browser sends goes through vaultScope.resolveVaultPath. Nothing
// in this file may construct a filesystem path any other way. The one route
// that takes a machine path rather than a vault-relative one, /vault/locate,
// hands it whole to vaultLocate.locateVault — it names a directory to
// register, the same thing `cast files add <dir>` accepts, and the token that
// reaches it already spawns shells on /term/*.

import { spawn } from "child_process";
import * as fs from "fs";
import * as fsp from "fs/promises";
import * as http from "http";
import * as path from "path";
import { WebSocketServer, WebSocket } from "ws";
import {
  authorizeLocalRequest,
  corsHeaders,
  onWsUpgrade,
  originAllowed,
  tokenMatches,
  type TerminalServerOptions,
} from "../terminal/terminalServer.js";
import { isVaultMarkdownPath, VAULT_MAX_SERVE_BYTES } from "@codecast/shared/contracts";
import type {
  VaultFileEntry,
  VaultInfo,
  VaultLocateResponse,
  VaultOpRequest,
  VaultScanResponse,
  VaultWriteResponse,
  VaultWsEvent,
  VaultWsHello,
} from "@codecast/shared/contracts";
import { createVaultFile, moveToTrash, withPathLock, writeVaultFile } from "./vaultFs.js";
import { invalidateGitStatus } from "../code/codeGit.js";
import { findVault, listVaults, setVaultNoteCount } from "./vaultRegistry.js";
import { locateVault } from "./vaultLocate.js";
import {
  foldCase,
  isRepoVaultRoot,
  isVaultDocumentPath,
  isVaultTextBody,
  isVaultWritablePath,
  normalizeVaultPath,
  resolveVaultPath,
  revealCommand,
  scanVault,
  vaultContentHash,
  vaultContentType,
  vaultResponseSecurityHeaders,
} from "./vaultScope.js";
import { mintVaultCapability, redactVaultUrl, vaultCapabilityAllows } from "./vaultCapability.js";
import { VaultWatchHub, type VaultWatchHubOptions } from "./vaultWatcher.js";

const VAULT_WS_PATH = "/vault/ws";
/** A source file or a note is text and an attachment is a picture, not a disk
 *  image. */
const MAX_WRITE_BYTES = 25 * 1024 * 1024;
const MAX_OP_BYTES = 256 * 1024;

export interface VaultServerOptions extends TerminalServerOptions {
  /** ~/.codecast — where the vault registry lives inside config.json. */
  configDir: string;
  /** Watch/reconcile intervals, for tests that can't wait a minute. */
  watch?: VaultWatchHubOptions;
}

// One hub per process, owned by attachVaultServer. HTTP scans keep a vault warm
// through it when it exists; the routes work without it (a bare HTTP harness in
// tests, or before the WS endpoint is attached).
let hub: VaultWatchHub | null = null;
// One line per daemon boot, not one per image (see the compatibility note in
// handleVaultHttp).
let legacyBearerUrlLogged = false;

export function sendJson(res: http.ServerResponse, status: number, headers: Record<string, string>, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > limit) return null;
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Resolve a request's vault + path together: both must check out before any
 *  filesystem call happens. Reads take any in-scope path; `writable` narrows it
 *  to isVaultWritablePath, the set PUT and the create op insist on. */
function scoped(
  vault: VaultInfo,
  rawPath: string | null,
  opts: { writable?: boolean; allowIgnored?: boolean } = {},
): { rel: string; abs: string } | null {
  const rel = normalizeVaultPath(rawPath ?? "");
  if (rel === null || rel === "") return null;
  if (opts.writable && !isVaultWritablePath(rel)) return null;
  const abs = resolveVaultPath(vault.root, rel, { allowIgnored: opts.allowIgnored });
  if (!abs) return null;
  return { rel, abs };
}

function entryFor(rel: string, stat: fs.Stats): VaultFileEntry {
  return stat.isDirectory()
    ? { path: rel, mtime: Math.round(stat.mtimeMs), size: 0, dir: true }
    : { path: rel, mtime: Math.round(stat.mtimeMs), size: stat.size };
}

async function handleScan(
  res: http.ServerResponse,
  headers: Record<string, string>,
  vault: VaultInfo,
  configDir: string,
  includeIgnored: boolean,
): Promise<void> {
  const files = await scanVault(vault.root, { includeIgnored });
  // Markdown only. The scan lists code and attachments too now, and "312 notes"
  // next to a vault has to mean notes — counting every file in a repo would
  // turn the picker's one number into noise. Ignored markdown (a worktree's
  // copy of the docs, a generated bundle) is not a note either.
  const noteCount = files.filter((f) => !f.dir && !f.ignored && isVaultMarkdownPath(f.path)).length;
  try {
    setVaultNoteCount(configDir, vault.id, noteCount);
  } catch {}
  hub?.touch(vault);
  const body: VaultScanResponse = {
    vault: { ...vault, note_count: noteCount },
    files,
    scanned_at: Date.now(),
    repo: isRepoVaultRoot(vault.root),
  };
  sendJson(res, 200, headers, body);
}

async function handleGetFile(
  res: http.ServerResponse,
  headers: Record<string, string>,
  vault: VaultInfo,
  rawPath: string | null,
): Promise<void> {
  // Reads admit ignored paths: the tree can list them (scan?ignored=1), and a
  // row that 404s on click is worse than no row. Writes admit them only when
  // the request opts in (handlePutFile/handleOp).
  const target = scoped(vault, rawPath, { allowIgnored: true });
  if (!target) return sendJson(res, 400, headers, { error: "bad path" });
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(target.abs);
  } catch {
    return sendJson(res, 404, headers, { error: "not found" });
  }
  if (!stat.isFile()) return sendJson(res, 404, headers, { error: "not found" });
  // Every non-ignored file is readable now, so a repo can point this at a
  // multi-gigabyte database or a core dump. readFile on one would take the
  // daemon down; the cap sits well above any real attachment.
  if (stat.size > VAULT_MAX_SERVE_BYTES) {
    return sendJson(res, 413, headers, { error: "too large", size: stat.size });
  }
  const data = await fsp.readFile(target.abs);
  // A file its mode refuses to write (0444) says so up front, so the editor can
  // show the lock before a save is refused, and confirm the force-overwrite.
  const writable = await fsp.access(target.abs, fs.constants.W_OK).then(() => true, () => false);
  res.writeHead(200, {
    ...headers,
    ...vaultResponseSecurityHeaders(target.rel),
    "Content-Type": vaultContentType(target.rel),
    "Content-Length": String(data.length),
    "Cache-Control": "no-cache",
    ETag: vaultContentHash(data),
    "X-Vault-Mtime": String(Math.round(stat.mtimeMs)),
    "X-Vault-Size": String(stat.size),
    ...(writable ? {} : { "X-Vault-Writable": "0", "X-Vault-Mode": (stat.mode & 0o7777).toString(8).padStart(4, "0") }),
  });
  res.end(data);
}

/** The one refusal a writable path can still earn from its bytes: source must
 *  be text. Documents are exempt, since an attachment is binary on purpose. */
function refusesBody(rel: string, body: Buffer): boolean {
  return !isVaultDocumentPath(rel) && !isVaultTextBody(body);
}

async function handlePutFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  headers: Record<string, string>,
  vault: VaultInfo,
  rawPath: string | null,
  allowIgnored: boolean,
  force: boolean,
): Promise<void> {
  const target = scoped(vault, rawPath, { writable: true, allowIgnored });
  if (!target) return sendJson(res, 400, headers, { error: "bad path" });
  const body = await readBody(req, MAX_WRITE_BYTES);
  if (!body) return sendJson(res, 413, headers, { error: "too large" });
  if (refusesBody(target.rel, body)) return sendJson(res, 415, headers, { error: "binary" });

  const ifMatch = (req.headers["if-match"] as string | undefined)?.replace(/"/g, "").trim();
  const baseMtimeRaw = req.headers["x-vault-base-mtime"] as string | undefined;
  const baseMtime = baseMtimeRaw ? Number(baseMtimeRaw) : NaN;
  const hasGuard = !!ifMatch || Number.isFinite(baseMtime);

  // Read, compare and write as one step per file. Without the lock two saves
  // carrying the same If-Match both pass the compare and the second silently
  // overwrites the first, which is the exact loss the guard exists to stop.
  await withPathLock(target.abs, async () => {
    const stat = await fsp.stat(target.abs).then((st) => (st.isFile() ? st : null), () => null);

    // A file someone marked read-only (generated code, a checked-out lock file)
    // is not replaced just because its directory is writable; the editor has
    // to ask the person and resend with force=1, as VS Code and vim do.
    if (stat && !force && !(await fsp.access(target.abs, fs.constants.W_OK).then(() => true, () => false))) {
      return sendJson(res, 403, headers, { error: "read-only" });
    }

    if (hasGuard) {
      // The guard is what stops a stale editor tab from silently overwriting a
      // change made on disk (or by another tab) since it last read the file.
      // Only a guarded save reads the current bytes: an unguarded one would
      // hold the lock through a full read nobody uses.
      const current = stat ? { data: await fsp.readFile(target.abs), stat } : null;
      const currentEtag = current ? vaultContentHash(current.data) : null;
      const currentMtime = current ? Math.round(current.stat.mtimeMs) : null;
      const mismatch = ifMatch
        ? ifMatch !== currentEtag
        : currentMtime === null || currentMtime !== Math.round(baseMtime);
      if (mismatch) {
        res.writeHead(409, {
          ...headers,
          ...vaultResponseSecurityHeaders(target.rel),
          "Content-Type": current ? vaultContentType(target.rel) : "application/json",
          ETag: currentEtag ?? "",
          "X-Vault-Mtime": String(currentMtime ?? 0),
          "X-Vault-Size": String(current?.stat.size ?? 0),
        });
        res.end(current ? current.data : JSON.stringify({ error: "conflict" }));
        return;
      }
    }

    const after = await writeVaultFile(target.abs, body);
    // The gutter and the tree colors read git status next; a cached status
    // from before this write would show the file as it was.
    invalidateGitStatus(vault.id);
    const written: VaultWriteResponse = {
      path: target.rel,
      mtime: Math.round(after.mtimeMs),
      size: after.size,
      etag: vaultContentHash(body),
    };
    sendJson(res, 200, headers, written);
  });
}

async function handleOp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  headers: Record<string, string>,
  vault: VaultInfo,
  allowIgnored: boolean,
): Promise<void> {
  const raw = await readBody(req, MAX_OP_BYTES);
  if (!raw) return sendJson(res, 413, headers, { error: "too large" });
  let op: VaultOpRequest;
  try {
    op = JSON.parse(raw.toString("utf8"));
  } catch {
    return sendJson(res, 400, headers, { error: "bad request" });
  }

  const target = scoped(vault, op?.path ?? null, { allowIgnored });
  if (!target) return sendJson(res, 400, headers, { error: "bad path" });

  // One stat answers "does it exist" and "what is it"; null when it is absent.
  const statOrNull = (p: string) => fsp.stat(p).catch(() => null);
  const targetStat = await statOrNull(target.abs);

  // A rename or a trash is a write, so a file must be one PUT could write: a
  // binary in a source tree (a .zip, a font, a compiled object) is shown, never
  // moved or destroyed from here. Directories are exempt: reorganising folders
  // is an ordinary operation whatever they hold.
  if (op.op === "rename" || op.op === "delete") {
    if (targetStat?.isFile() && !isVaultWritablePath(target.rel)) {
      return sendJson(res, 400, headers, { error: "read-only" });
    }
  }

  if (op.op === "reveal") {
    // Hand the path to the platform's file manager (or its default app). The
    // path is already confined to the vault by scoped(); argv is passed as an
    // ARRAY with no shell, so a filename can never be read as a command.
    if (!targetStat) return sendJson(res, 404, headers, { error: "not found" });
    const { cmd, args } = revealCommand(process.platform, target.abs, op.mode ?? "reveal");
    try {
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.unref();
      child.on("error", () => {});
    } catch {
      return sendJson(res, 500, headers, { error: "could not open" });
    }
    return sendJson(res, 200, headers, { ok: true });
  }

  if (op.op === "mkdir") {
    await fsp.mkdir(target.abs, { recursive: true });
    return sendJson(res, 200, headers, { ok: true });
  }

  // Create, rename and delete take the per-path lock a PUT holds and re-check
  // existence inside it, so a save racing one of them sees a settled file.
  if (op.op === "create") {
    if (!isVaultWritablePath(target.rel)) return sendJson(res, 400, headers, { error: "bad path" });
    const content = Buffer.from(op.content ?? "");
    if (refusesBody(target.rel, content)) return sendJson(res, 415, headers, { error: "binary" });
    return withPathLock(target.abs, async () => {
      let stat: fs.Stats;
      try {
        stat = await createVaultFile(target.abs, content);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return sendJson(res, 409, headers, { error: "exists" });
        throw err;
      }
      invalidateGitStatus(vault.id);
      sendJson(res, 200, headers, { ok: true, file: entryFor(target.rel, stat) });
    });
  }

  if (op.op === "rename") {
    const dest = scoped(vault, op.to ?? null, { allowIgnored });
    if (!dest) return sendJson(res, 400, headers, { error: "bad path" });
    return withPathLock([target.abs, dest.abs], async () => {
      const source = await statOrNull(target.abs);
      if (!source) return sendJson(res, 404, headers, { error: "not found" });
      // The read-only rule holds both ways: a file renamed to a binary name
      // (a.ts to a.dylib) could never be renamed back or trashed from here.
      if (source.isFile() && !isVaultWritablePath(dest.rel)) {
        return sendJson(res, 400, headers, { error: "bad path" });
      }
      // "exists" must not block a case-only rename ("notes" → "Notes"): on the
      // case-insensitive filesystems macOS ships, the destination exists
      // because dest IS the source. Same-inode means same entry — let it through.
      const destStat = await statOrNull(dest.abs);
      if (destStat) {
        const same = source.ino === destStat.ino && foldCase(target.abs) === foldCase(dest.abs);
        if (!same) return sendJson(res, 409, headers, { error: "exists" });
      }
      await fsp.mkdir(path.dirname(dest.abs), { recursive: true });
      await fsp.rename(target.abs, dest.abs);
      const stat = await fsp.stat(dest.abs);
      invalidateGitStatus(vault.id);
      sendJson(res, 200, headers, { ok: true, file: entryFor(dest.rel, stat) });
    });
  }

  if (op.op === "delete") {
    return withPathLock(target.abs, async () => {
      if (!(await statOrNull(target.abs))) return sendJson(res, 404, headers, { error: "not found" });
      try {
        moveToTrash(vault.root, target.abs);
      } catch {
        return sendJson(res, 500, headers, { error: "could not move to trash" });
      }
      invalidateGitStatus(vault.id);
      sendJson(res, 200, headers, { ok: true });
    });
  }

  sendJson(res, 400, headers, { error: "unknown op" });
}

/**
 * HTTP endpoints for the vault feature. Returns true when the request was
 * handled — the same contract as handleTerminalHttp, so the daemon's request
 * handler grows by one line.
 */
export function handleVaultHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  opts: VaultServerOptions,
): boolean {
  const url = req.url ?? "";
  if (!url.startsWith("/vault/")) return false;
  const headers = corsHeaders(req.headers.origin, opts);

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Content-Type": "application/json", ...headers });
    res.end();
    return true;
  }

  const parsed = new URL(url, "http://localhost");
  const params = parsed.searchParams;

  // Attachments are loaded straight into <img>/<video> tags, which can set
  // neither an Authorization header nor an Origin — so a file READ may instead
  // present a capability in the query string and stand on that alone.
  //
  // That capability used to BE the loopback bearer, which is the secret that
  // also spawns shells on /term/ws. A URL is readable by whatever the URL
  // renders: an SVG from the vault, opened as a document, runs at the daemon's
  // origin and can read its own location. So the URL carries a vault-read
  // capability now (vaultCapability.ts) — one vault, reads only, expiring —
  // and it is accepted on this one route and nowhere else.
  const capInUrl =
    req.method === "GET" &&
    parsed.pathname === "/vault/file" &&
    vaultCapabilityAllows(params.get("cap"), opts.token, params.get("vault") ?? "");

  // COMPATIBILITY: a web build from before the capability still puts the
  // bearer in the URL. Accepted on reads only, for one release; the client
  // asks /vault/cap first and falls back to this only against a daemon that
  // has no such route. Remove with the release that retires those clients.
  const legacyTokenInUrl =
    !capInUrl &&
    req.method === "GET" &&
    parsed.pathname === "/vault/file" &&
    !params.get("cap") &&
    tokenMatches(params.get("token"), opts);
  if (legacyTokenInUrl && !legacyBearerUrlLogged) {
    legacyBearerUrlLogged = true;
    opts.log("[VAULT] a client read an attachment with the loopback bearer in the URL; update the web build");
  }

  if (!capInUrl && !legacyTokenInUrl && !authorizeLocalRequest(req, opts)) {
    sendJson(res, 403, headers, { error: "forbidden" });
    return true;
  }

  const dispatch = async (): Promise<void> => {
    // Mint the read capability an attachment URL carries. Behind the full
    // envelope, like every other route: a caller that cannot authenticate
    // cannot ask for one.
    if (req.method === "GET" && parsed.pathname === "/vault/cap") {
      const vaultId = params.get("vault") ?? "";
      if (!findVault(opts.configDir, vaultId)) return sendJson(res, 404, headers, { error: "unknown vault" });
      return sendJson(res, 200, headers, mintVaultCapability(opts.token, vaultId));
    }
    if (req.method === "GET" && parsed.pathname === "/vault/roots") {
      return sendJson(res, 200, headers, { vaults: listVaults(opts.configDir) });
    }
    if (req.method === "GET" && parsed.pathname === "/vault/locate") {
      const localPath = params.get("path") ?? "";
      const located = localPath && path.isAbsolute(localPath) ? locateVault(opts.configDir, localPath) : null;
      if (!located) return sendJson(res, 404, headers, { error: "no such path" });
      const body: VaultLocateResponse = located;
      return sendJson(res, 200, headers, body);
    }

    const vault = findVault(opts.configDir, params.get("vault") ?? "");
    if (!vault) return sendJson(res, 404, headers, { error: "unknown vault" });

    if (req.method === "GET" && parsed.pathname === "/vault/scan") {
      return handleScan(res, headers, vault, opts.configDir, params.get("ignored") === "1");
    }
    if (req.method === "GET" && parsed.pathname === "/vault/file") {
      return handleGetFile(res, headers, vault, params.get("path"));
    }
    if (req.method === "PUT" && parsed.pathname === "/vault/file") {
      return handlePutFile(
        req, res, headers, vault, params.get("path"), params.get("ignored") === "1", params.get("force") === "1",
      );
    }
    if (req.method === "POST" && parsed.pathname === "/vault/op") {
      return handleOp(req, res, headers, vault, params.get("ignored") === "1");
    }
    sendJson(res, 404, headers, { error: "not found" });
  };

  void dispatch().catch((err) => {
    opts.log(`[VAULT] ${req.method} ${redactVaultUrl(url)} failed: ${(err as Error)?.message ?? err}`);
    if (!res.headersSent) sendJson(res, 500, headers, { error: "server error" });
    else res.end();
  });
  return true;
}

/** The process's watch hub, once attachVaultServer has created it. The mirror
 *  pusher subscribes through this so a mirrored vault reuses the SAME watcher
 *  the browser does — a second RecursiveWatcher on the same tree would double
 *  the fs pressure and could see a different file set than the routes serve. */
export function vaultWatchHub(): VaultWatchHub | null {
  return hub;
}

/** Wire WS /vault/ws onto the shared loopback server and own the watch hub. */
export function attachVaultServer(server: http.Server, opts: VaultServerOptions): { close(): void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  hub = new VaultWatchHub({ log: opts.log, ...opts.watch });

  const detach = onWsUpgrade(server, VAULT_WS_PATH, (req, socket, head) => {
    if (!originAllowed(req.headers.origin, opts)) {
      opts.log(`[VAULT] Rejected WS from origin ${req.headers.origin ?? "(none)"}`);
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => handleVaultSocket(ws, opts));
  });

  return {
    close() {
      detach();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      hub?.stop();
      hub = null;
    },
  };
}

function handleVaultSocket(ws: WebSocket, opts: VaultServerOptions): void {
  let unsubscribe: (() => void) | null = null;
  const send = (obj: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  };
  const fail = (message: string) => {
    send({ type: "error", message });
    ws.close(4000, message.slice(0, 100));
  };
  const cleanup = () => {
    unsubscribe?.();
    unsubscribe = null;
  };

  // Nothing is watched until the token in the hello checks out — same shape as
  // the terminal channel, including the timeout on a client that never speaks.
  const helloTimeout = setTimeout(() => fail("hello timeout"), 10_000);
  helloTimeout.unref?.();

  ws.once("message", (raw, isBinary) => {
    clearTimeout(helloTimeout);
    if (isBinary) return fail("expected hello");
    let hello: VaultWsHello;
    try {
      hello = JSON.parse(raw.toString("utf8"));
    } catch {
      return fail("bad hello");
    }
    if (hello.type !== "hello") return fail("bad hello");
    if (!tokenMatches(hello.token, opts)) return fail("forbidden");
    const vault = findVault(opts.configDir, hello.vault ?? "");
    if (!vault) return fail("unknown vault");
    if (!hub) return fail("watcher unavailable");

    unsubscribe = hub.subscribe(vault, (event: VaultWsEvent) => send(event));
    // The client's first move after connecting is to reconcile its file table
    // against a fresh scan; "reset" is exactly that instruction.
    send({ type: "reset", vault: vault.id } satisfies VaultWsEvent);
    opts.log(`[VAULT] watching ${vault.root}`);
  });

  ws.on("close", cleanup);
  ws.on("error", cleanup);
}
