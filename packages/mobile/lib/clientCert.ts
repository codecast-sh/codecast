// The rules for the client certificate a self-hosted server's proxy asks the
// phone for (nginx ssl_verify_client, Caddy client auth, Cloudflare Access with
// mTLS), with no React Native in it so bun can test it. lib/clientCertConfig
// holds the native half (the keychain, the TLS hooks) and wires it into fetch
// and the socket.
//
// One identity per server, kept under that server's own key, presented only to
// that server's exact origin over https. The passphrase and the key never reach
// a log, an error or a report: nothing here ever sees either, and every message
// below says what was wrong, not what was typed.

import { originOf, requestUrl } from './accessHeaders';
import { type CertRefusalKind, clientCertRefusalOf, hostOf } from './serverUrl';

/** What the form shows of an identity: never the key, never the file. Times are ms. */
export type CertInfo = { subject: string; issuer: string; notBefore: number; notAfter: number };

/** The keychain key of one server's identity is scopedKey(CLIENT_CERT_KEY, ns) and its origin. */
export const CLIENT_CERT_KEY = 'codecast.server_client_cert';

/** What a server's certificate row holds while its form is open: the stored
 *  identity, a new one waiting for Connect (a native handle, not the key), or
 *  the stored one marked for removal. */
export type CertDraft = {
  saved: CertInfo | null;
  staged: { handle: string; info: CertInfo } | null;
  removed: boolean;
  /** The server holds an identity the keychain cannot read yet (the phone has not
   *  been unlocked since a restart): not the same as none. */
  locked?: boolean;
};

export const EMPTY_CERT_DRAFT: CertDraft = { saved: null, staged: null, removed: false };

/** The identity the row stands for now, or null when it has none. */
export function draftInfo(draft: CertDraft): CertInfo | null {
  if (draft.staged) return draft.staged.info;
  return draft.removed ? null : draft.saved;
}

/** The draft for the server a check or a Connect is about. The row's saved
 *  identity and its removal belong to the server the form was opened for
 *  (`sameAsSaved`); a form whose address was edited to another server has only
 *  what is stored for that one (`stored`, nothing when it holds none), and a
 *  staged identity, which the person picked for the address typed. */
export function effectiveDraft(draft: CertDraft, sameAsSaved: boolean, stored: CertInfo | 'locked' | null): CertDraft {
  return { saved: stored === 'locked' ? null : stored, locked: stored === 'locked', staged: draft.staged, removed: sameAsSaved && draft.removed };
}

/** What a check presents: the staged identity, else the stored one unless the form removed it. */
export function checkChoice(draft: CertDraft): { handle: string | null; keepStored: boolean } {
  return { handle: draft.staged?.handle ?? null, keepStored: !draft.staged && !draft.removed };
}

/** What Connect does to the stored identity: replace it, remove it, or leave it. */
export type CertChange = { kind: 'set'; handle: string } | { kind: 'remove' } | null;

export function certChangeOf(draft: CertDraft): CertChange {
  if (draft.staged) return { kind: 'set', handle: draft.staged.handle };
  return draft.removed && (draft.saved || draft.locked) ? { kind: 'remove' } : null;
}

// --- import ------------------------------------------------------------------

/** The reasons an import is refused (the native module's error codes). */
export type ImportFailure = 'wrong_passphrase' | 'not_p12' | 'no_key' | 'no_cert' | 'unsupported' | 'unreadable' | 'unavailable';

const IMPORT_FAILURES: Record<string, ImportFailure> = {
  ERR_WRONG_PASSPHRASE: 'wrong_passphrase',
  ERR_NOT_P12: 'not_p12',
  ERR_NO_KEY: 'no_key',
  ERR_NO_CERT: 'no_cert',
  ERR_UNSUPPORTED_P12: 'unsupported',
  ERR_UNREADABLE: 'unreadable',
};

/** The failure a native import error stands for. Reads the code only, so the
 *  error's own text (which a platform may fill from the input) is never used. */
export function importFailureOf(err: unknown): ImportFailure {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  return (typeof code === 'string' && IMPORT_FAILURES[code]) || 'unavailable';
}

const IMPORT_REFUSALS: Record<ImportFailure, string> = {
  wrong_passphrase: 'Wrong passphrase',
  not_p12: 'That file is not a .p12 certificate',
  no_key: 'That file has no private key',
  no_cert: 'That file has no certificate',
  unsupported: "iOS can't read that file's encryption. Export it again in the legacy format",
  unreadable: "Couldn't read that file",
  unavailable: "Couldn't import that certificate",
};

export function importRefusal(failure: ImportFailure): string {
  return IMPORT_REFUSALS[failure];
}

// --- what the row says ---------------------------------------------------------

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 4 Mar 2027, in UTC so the same certificate reads the same everywhere. */
export function certDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** The expiry line of a row, and whether it is already past. A certificate that
 *  is not valid yet counts as expired too: the server refuses both. */
export function certExpiry(info: CertInfo, now: number): { text: string; expired: boolean } {
  if (now > info.notAfter) return { text: `Expired ${certDate(info.notAfter)}`, expired: true };
  if (now < info.notBefore) return { text: `Valid from ${certDate(info.notBefore)}`, expired: true };
  return { text: `Expires ${certDate(info.notAfter)}`, expired: false };
}

// --- refusals ------------------------------------------------------------------

/** 'required': the server wants a certificate and the phone sent none.
 *  'rejected': the server turned the one the phone sent away. */
export type CertRefusal = CertRefusalKind;

/** The proxy's own words, when it answers with a page instead of ending the
 *  handshake. nginx ssl_verify_client says the first for no certificate and the
 *  second for one its CA did not sign (or one that expired). */
export function certRefusalOfPage(res: { status: number; contentType?: string | null; body: string }): CertRefusal | null {
  if (res.status !== 400 || !/\bhtml\b/i.test(res.contentType ?? '')) return null;
  if (/No required SSL certificate was sent/i.test(res.body)) return 'required';
  if (/The SSL certificate error/i.test(res.body)) return 'rejected';
  return null;
}

/** A body this long is not an error page worth reading. */
export const MAX_REFUSAL_PAGE = 16 * 1024;

/** What the app says when a request it makes is refused: the server and the
 *  setting that fixes it (Settings > Servers, Edit, the certificate row). */
export function certRefusalMessage(serverUrl: string, kind: CertRefusal): string {
  const host = hostOf(serverUrl);
  return kind === 'required' ? `${host} needs a certificate. See Settings > Servers` : `${host} refused the certificate. See Settings > Servers`;
}

/** The error a refused request fails with: a TypeError, as every transient
 *  network failure is, so the auth refresh keeps the person signed in. */
export function certRefusedError(serverUrl: string, kind: CertRefusal): TypeError {
  return Object.assign(new TypeError(certRefusalMessage(serverUrl, kind)), { clientCertRefused: kind });
}

export const certRefusalOf: (err: unknown) => CertRefusal | null = clientCertRefusalOf;

type FetchLike = (input: any, init?: any) => Promise<Response>;

/** The native layer's reading of why a request to `origin` that began at `since`
 *  (ms) failed, once. A refusal from another origin, from before the request
 *  began, or already read is not its answer. */
export type TakeRefusal = (origin: string, since: number) => CertRefusal | null;

/**
 * `baseFetch` that recognizes a certificate refusal from the server's exact
 * origin and reports it to `onRefused`: a failed connection that the native
 * layer says the TLS handshake ended (`takeRefusal`), or a 400 page in nginx's
 * words. The refusal is thrown as a TypeError (certRefusedError). Requests to any
 * other origin, and every other failure, pass through as they came.
 */
export function withClientCertRefusal<F extends FetchLike>(
  baseFetch: F,
  opts: { serverUrl: string; takeRefusal: TakeRefusal; onRefused?: (kind: CertRefusal) => void },
): F {
  const serverOrigin = originOf(opts.serverUrl);
  const refuse = (kind: CertRefusal): never => {
    try { opts.onRefused?.(kind); } catch {}
    throw certRefusedError(opts.serverUrl, kind);
  };
  const wrapped = async (input: any, init?: any) => {
    if (!serverOrigin || originOf(requestUrl(input)) !== serverOrigin) return baseFetch(input, init);
    let res: Response;
    // What the native layer says about a refusal is read for this origin, and
    // only if it happened after this request began.
    const began = Date.now();
    try {
      res = await baseFetch(input, init);
    } catch (err) {
      const kind = safely(() => opts.takeRefusal(serverOrigin, began));
      if (kind) refuse(kind);
      throw err;
    }
    if (res.status === 400) {
      const kind = await refusalOfResponse(res);
      if (kind) refuse(kind);
    }
    return res;
  };
  return wrapped as F;
}

function safely<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

async function refusalOfResponse(res: Response): Promise<CertRefusal | null> {
  try {
    const contentType = res.headers?.get?.('content-type') ?? null;
    if (!/\bhtml\b/i.test(contentType ?? '')) return null;
    const body = (await res.clone().text()).slice(0, MAX_REFUSAL_PAGE);
    return certRefusalOfPage({ status: res.status, contentType, body });
  } catch {
    return null;
  }
}

/** Whether a socket handshake that failed was the server's TLS layer turning
 *  the phone away over its certificate: a peer alert iOS reports as an OSStatus
 *  (-9825 to -9829 bad, unsupported, revoked, expired or unknown certificate,
 *  -9831 unknown CA, -9832 access denied), or the request for one that went
 *  unanswered (-9842). -9824 (handshake failed) alone is not enough: it says
 *  nothing of the certificate unless the server asked for one, which only the
 *  native layer knows, or the URL error that names it (-1205
 *  rejected, -1206 required). The server's own certificate failing here (-9807,
 *  -9813, -9843 ...) is a different problem and is not named. */
export function isCertSocketError(message: unknown): boolean {
  return typeof message === 'string' && /(?:OSStatus|error)\W+-98(?:2[5-9]|3[12]|42)\b|-1205\b|-1206\b/i.test(message);
}

type SocketCtor = new (url: string | URL, protocols?: string | string[], options?: unknown) => WebSocket;

/**
 * `Native` that tells `onRefused` when a socket to the server's exact origin
 * fails the way a refused certificate does (`takeRefusal` gives the native
 * layer's reading of why). Sockets to anywhere else, and every other failure,
 * are left alone.
 */
export function certRefusalWebSocket(
  Native: typeof WebSocket,
  opts: {
    serverUrl: string;
    takeRefusal: TakeRefusal;
    onRefused: (kind: CertRefusal) => void;
    /** Whether this phone holds a certificate for the server. The socket's own
     *  error is the same for a missing and a refused one, so this decides. */
    holdsCert: boolean;
    /** A socket that never opened and named no reason: the server may be turning
     *  the phone away over HTTP (nginx's 400 page), which only a request can read. */
    onHandshakeFailed?: (url: string) => void;
  },
): typeof WebSocket {
  const Base = Native as unknown as SocketCtor;
  const serverOrigin = originOf(opts.serverUrl);
  class CertRefusalSocket extends Base {
    constructor(url: string | URL, protocols?: string | string[], options?: unknown) {
      super(url, protocols, options);
      if (serverOrigin && originOf(String(url)) === serverOrigin) {
        const began = Date.now();
        let opened = false;
        this.addEventListener('open', () => { opened = true; });
        this.addEventListener('error', (event) => {
          const message = (event as unknown as { message?: unknown }).message;
          const kind = safely(() => opts.takeRefusal(serverOrigin, began)) ?? (isCertSocketError(message) ? (opts.holdsCert ? 'rejected' : 'required') : null);
          if (kind) opts.onRefused(kind);
          else if (!opened) safely(() => opts.onHandshakeFailed?.(String(url)));
        });
      }
    }
  }
  return CertRefusalSocket as unknown as typeof WebSocket;
}

// --- a check -----------------------------------------------------------------

/** What the native check takes: one request, run in a session of its own. */
export type CheckOptions = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  timeoutMs: number;
  /** The staged identity to present, else the one `key` holds, else none. */
  handle: string | null;
  key: string | null;
};
export type CheckResult = { status: number; headers: Record<string, string>; body: string };
export type NativeCheck = (options: CheckOptions) => Promise<CheckResult>;

/** A header set in any of the shapes fetch takes, as a plain record. */
export function headerRecord(headers: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const pair of headers) if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
  } else if (typeof (headers as { forEach?: unknown }).forEach === 'function') {
    (headers as { forEach: (fn: (value: unknown, name: unknown) => void) => void }).forEach((value, name) => { out[String(name)] = String(value); });
  } else {
    for (const [name, value] of Object.entries(headers as Record<string, unknown>)) out[name] = String(value);
  }
  return out;
}

/** The sentence for a check that could not read the stored certificate yet. */
export function certLockedMessage(serverUrl: string): string {
  return `${hostOf(serverUrl)}: unlock the phone to read the certificate`;
}

function checkFailure(serverUrl: string, err: unknown): TypeError {
  const code = err && typeof err === 'object' ? (err as { code?: unknown }).code : undefined;
  if (code === 'ERR_CERT_REQUIRED') return certRefusedError(serverUrl, 'required');
  if (code === 'ERR_CERT_REJECTED') return certRefusedError(serverUrl, 'rejected');
  if (code === 'ERR_KEYCHAIN_LOCKED') return Object.assign(new TypeError(certLockedMessage(serverUrl)), { clientCertLocked: true });
  return new TypeError('Network request failed');
}

/**
 * A fetch for the requests of one check of `serverUrl`: they go to the native
 * check (a session of its own, one per request) instead of React Native's shared
 * one, so nothing an open connection or a resumed TLS session remembers can stand
 * in for the certificate, and the app's own requests never present the one under
 * test. A refusal comes back as certRefusedError, a locked keychain as its own
 * sentence. Requests to another origin go to `passthrough` as they came, and a
 * request this cannot carry (not a string address, not a string body) fails
 * rather than fall back to the shared session.
 */
export function nativeCheckFetch(
  run: NativeCheck,
  opts: { serverUrl: string; handle: string | null; key: string | null; timeoutMs: number; passthrough: FetchLike },
): FetchLike {
  const serverOrigin = originOf(opts.serverUrl);
  const carry: FetchLike = async (input, init) => {
    if (typeof input !== 'string' && !(typeof URL !== 'undefined' && input instanceof URL)) throw new TypeError('Network request failed');
    const body = init?.body;
    if (body !== undefined && body !== null && typeof body !== 'string') throw new TypeError('Network request failed');
    if (init?.signal?.aborted) throw new TypeError('Network request failed');
    let res: CheckResult;
    try {
      res = await run({
        url: String(input),
        method: String(init?.method ?? 'GET').toUpperCase(),
        headers: headerRecord(init?.headers),
        body: typeof body === 'string' ? body : null,
        timeoutMs: opts.timeoutMs,
        handle: opts.handle,
        key: opts.handle ? null : opts.key,
      });
    } catch (err) {
      throw checkFailure(opts.serverUrl, err);
    }
    return new Response(res.body, { status: res.status, headers: res.headers });
  };
  const checked = withClientCertRefusal(carry, { serverUrl: opts.serverUrl, takeRefusal: () => null });
  return (async (input: any, init?: any) => {
    if (!serverOrigin || originOf(requestUrl(input)) !== serverOrigin) return opts.passthrough(input, init);
    return checked(input, init);
  }) as FetchLike;
}

/** The line of the Connect card: the certificate's name, in red once it is past. */
export function certCardLine(info: CertInfo, now: number): { text: string; expired: boolean } {
  const { expired } = certExpiry(info, now);
  return { text: expired ? `With expired certificate ${info.subject}` : `With certificate ${info.subject}`, expired };
}
