/**
 * `cast imsg` from a cloud host: the request crosses the laptop link to the
 * person's Mac, the way `cast computer --on laptop` does
 * (docs/architecture/computer-remote.md), on the bridge's `/imsg` face.
 *
 * The laptop decides everything. A host reaches Messages only while the
 * person has granted it on the laptop (`laptopMessages` in hosts.json,
 * separate from the apps grant, never on a shared host), and the laptop then
 * runs the same runImsgVerb a local call runs, gated by the server on the
 * calling session's id: the privacy check before every read, the approval
 * card before a send. The host only says plainly why not.
 */

import { WebSocket } from "ws";
import * as os from "node:os";
import { askToRun, RUN_ON_LAPTOP } from "@codecast/shared/contracts/commandRun";
import type { CloudHost } from "../browser/cloudHost.js";
import { proveLaptopBridge } from "../browser/bridge/laptopLink.js";
import { CLOSE_BAD_TOKEN } from "../browser/bridge/protocol.js";
import { chooseLaptop } from "../computer/remoteClient.js";
import { GRANT_CHECKS, type ComputerHostGrant, type RemoteRequest } from "../computer/remoteGrant.js";
import { CLOSE_NOT_GRANTED, type RemoteSocket } from "../computer/remoteServe.js";
import { IMSG_VERBS, ImsgRefusal, type ImsgArgs, type ImsgVerb } from "./verbs.js";

export const IMSG_GRANT_LABEL = "Messages";

export const imsgGrantCommand = (hostId: string): string => `cast imsg remote grant --host ${hostId}`;

export const askForImsgGrant = (hostId: string, laptop: string): string =>
  askToRun(`Let sessions on this cloud host read and send your iMessage through ${laptop}?`, imsgGrantCommand(hostId), RUN_ON_LAPTOP);

/** Why a host's request may not reach Messages on this laptop, or null. */
export function imsgRemoteRefusal(host: CloudHost | undefined, r: Pick<RemoteRequest, "host" | "session" | "method">, laptop: string, now = Date.now()): string | null {
  if (!host) return `${laptop} no longer lets host ${r.host} in (its key was revoked, its link ended, or the host was removed)`;
  if (host.shared) return `${laptop} never shares its Messages with a host shared with teammates`;
  // The server checks the calling session's privacy, so a call that names none is never served.
  if (!r.session) return `${laptop} serves its Messages only to a codecast session, and this call names none: run it from your private session on the host`;
  const g: ComputerHostGrant | undefined = host.laptopMessages;
  if (!g) return `${laptop} has not let this host reach its Messages. Ask your person: ${askForImsgGrant(r.host, laptop)}`;
  for (const check of [GRANT_CHECKS.scope, GRANT_CHECKS.expiry]) {
    const why = check(g, { ...r, params: {} }, now, laptop);
    if (why) return `${why.replace("drive its apps", "reach its Messages").replace("access to the laptop's apps", "access to the laptop's Messages")}. Ask your person: ${askForImsgGrant(r.host, laptop)}`;
  }
  if (!(IMSG_VERBS as readonly string[]).includes(r.method)) return `${r.method} is not a cast imsg verb`;
  return null;
}

export interface ServeImsgOptions {
  host: string;
  session: string | null;
  laptop: string;
  /** The host's registry entry as it stands now, read on every request so a revoke binds at once. */
  hostEntry: () => CloudHost | undefined;
  /** Run one verb on this Mac for the calling session (imsg/run.ts runLocal). */
  run: (verb: ImsgVerb, args: ImsgArgs, session: string | null) => Promise<unknown>;
  log: (line: string) => void;
  onFirstUse?: (host: string) => void;
  sweepMs?: number;
  now?: () => number;
}

/** Only the fields a verb reads, so a host cannot hand the laptop anything else. */
function cleanArgs(raw: unknown): ImsgArgs {
  const a = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const s = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : undefined);
  return {
    ...(s("who") !== undefined ? { who: s("who") } : {}),
    ...(s("query") !== undefined ? { query: s("query") } : {}),
    ...(s("text") !== undefined ? { text: s("text") } : {}),
    ...(s("since") !== undefined ? { since: s("since") } : {}),
    ...(s("chat") !== undefined ? { chat: s("chat") } : {}),
    ...(s("approval") !== undefined ? { approval: s("approval") } : {}),
    ...(typeof a.limit === "number" ? { limit: a.limit } : {}),
    ...(a.unread === true ? { unread: true } : {}),
  };
}

/** The laptop end: one host session's `/imsg` socket. */
export function serveImsgSocket(ws: RemoteSocket, o: ServeImsgOptions): void {
  const now = o.now ?? Date.now;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  const where = `${o.host}${o.session ? ` session ${o.session}` : ""}`;
  o.log(`[IMSG-REMOTE] ${where} connected`);

  const sweep = setInterval(() => {
    if (imsgRemoteRefusal(o.hostEntry(), { host: o.host, session: o.session, method: "ls" }, o.laptop, now())) {
      o.log(`[IMSG-REMOTE] ${where} cut off`);
      ws.close(CLOSE_NOT_GRANTED, "grant revoked");
    }
  }, o.sweepMs ?? 2_000);

  const reply = (id: number, body: { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } }) => {
    if (!closed) ws.send(JSON.stringify({ id, ...body }));
  };

  const handle = async (raw: string): Promise<void> => {
    let req: { id?: unknown; verb?: unknown; args?: unknown };
    try { req = JSON.parse(raw); } catch { return; }
    const id = typeof req.id === "number" ? req.id : -1;
    const verb = typeof req.verb === "string" ? req.verb : "";
    const why = imsgRemoteRefusal(o.hostEntry(), { host: o.host, session: o.session, method: verb }, o.laptop, now());
    if (why) {
      o.log(`[IMSG-REMOTE] ${where} refused ${verb}: ${why.split(". Ask")[0]}`);
      return reply(id, { ok: false, error: { code: "remote_refused", message: why } });
    }
    o.onFirstUse?.(o.host);
    // Never the content: which verb, for whom.
    o.log(`[IMSG-REMOTE] ${where} ${verb}`);
    try {
      reply(id, { ok: true, result: await o.run(verb as ImsgVerb, cleanArgs(req.args), o.session) });
    } catch (err) {
      reply(id, { ok: false, error: { code: err instanceof ImsgRefusal ? err.code : "failed", message: err instanceof Error ? err.message : String(err) } });
    }
  };

  ws.on("message", (raw, isBinary) => {
    if (isBinary) return;
    chain = chain.then(() => handle(String(raw)));
  });
  ws.on("close", () => {
    closed = true;
    clearInterval(sweep);
    o.log(`[IMSG-REMOTE] ${where} left`);
  });
}

const REQUEST_TIMEOUT_MS = 60_000;
const CONNECT_BUDGET_MS = 5_000;

/** The host end: one verb on the person's Mac, its answer or its refusal. */
export async function runRemote(verb: ImsgVerb, args: ImsgArgs, o: { on: string; session: string | null; home?: string; owner?: string | null; timeoutMs?: number }): Promise<any> {
  if (!o.session) throw new ImsgRefusal("cast imsg runs only inside a codecast session nobody but your person can read, and this shell is in none", "NEEDS_SESSION");
  let link;
  try {
    link = chooseLaptop(o);
  } catch (err) {
    throw new ImsgRefusal(`Messages lives on your person's Mac: ${(err as Error).message}`, "NO_LAPTOP");
  }
  const notProven = await proveLaptopBridge(link);
  if (notProven) throw new ImsgRefusal(notProven.mode === "host" ? `${link.laptop}: ${notProven.reason}` : `${link.laptop} could not be reached`, "NO_LAPTOP");
  const q = new URLSearchParams({ token: link.token, ...(o.session ? { session: o.session } : {}) });
  const ws = new WebSocket(`ws://127.0.0.1:${link.port}/imsg?${q}`, { perMessageDeflate: false });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { ws.terminate(); reject(new ImsgRefusal(`${link.laptop} did not open its Messages socket in time`, "NO_LAPTOP")); }, CONNECT_BUDGET_MS);
      ws.once("open", () => { clearTimeout(timer); resolve(); });
      ws.once("unexpected-response", (_req, res) => {
        clearTimeout(timer);
        reject(new ImsgRefusal(res.statusCode === 403 || res.statusCode === 404
          ? `${link.laptop} runs a cast too old to share its Messages: cast devices update ${link.laptop}`
          : `${link.laptop} refused the Messages socket (HTTP ${res.statusCode})`, "NO_LAPTOP"));
      });
      ws.once("error", (err) => { clearTimeout(timer); reject(new ImsgRefusal(`${link.laptop}: ${err.message}`, "NO_LAPTOP")); });
    });
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new ImsgRefusal(`${link.laptop} did not answer ${verb} in time${verb === "send" ? "; check Messages before retrying, it may have sent" : ""}`, "TIMEOUT")), o.timeoutMs ?? REQUEST_TIMEOUT_MS);
      ws.on("message", (raw: Buffer) => {
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };
        try { msg = JSON.parse(String(raw)); } catch { return; }
        if (msg.id !== 1) return;
        clearTimeout(timer);
        if (msg.ok) resolve(msg.result);
        else reject(new ImsgRefusal(`on ${link.laptop}: ${msg.error?.message ?? "failed"}`, msg.error?.code ?? "failed"));
      });
      ws.on("close", (code: number) => {
        clearTimeout(timer);
        reject(new ImsgRefusal(
          code === CLOSE_NOT_GRANTED ? `${link.laptop} revoked this host's access to its Messages`
          : code === CLOSE_BAD_TOKEN ? `${link.laptop} refused this host's key (revoked there, or the link was renewed); retry once, then ask your person`
          : `the link to ${link.laptop} closed before it answered`, "NO_LAPTOP"));
      });
      ws.send(JSON.stringify({ id: 1, verb, args }));
    });
  } finally {
    if (ws.readyState === WebSocket.OPEN) ws.close(1000);
  }
}

export const laptopName = (): string => os.hostname().replace(/\.local$/, "");
