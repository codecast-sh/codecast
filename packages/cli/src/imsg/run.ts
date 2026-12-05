/**
 * Where a `cast imsg` verb runs, and what it runs with. On the person's Mac
 * with Messages on, it runs here against the local service; on a cloud host
 * it is routed to the person's Mac over the laptop link (imsg/remote.ts),
 * which runs the same runImsgVerb with the calling session's id.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { connectMessages, defaultSocketPath, ServiceUnavailable } from "@platform/imsg/service";
import type { MessagesBackend } from "@platform/imsg/messages";
import { apiPost, type PublishDeps } from "../castApi.js";
import { codecastPath } from "../codecastDir.js";
import { messagesEnabled } from "./settings.js";
import { ImsgRefusal, runImsgVerb, type ImsgArgs, type ImsgGate, type ImsgVerb, type SentLedger } from "./verbs.js";

type Endpoint = Pick<PublishDeps, "getCliEndpoint">;

/** The server's checks for one calling session (null: a plain terminal, the person). */
export function serverGate(deps: Endpoint, sessionId: string | null): ImsgGate {
  const post = async (route: string, body: Record<string, unknown>) => {
    try {
      return await apiPost({ ...deps, detectCurrentSessionId: () => sessionId }, route, { ...body, ...(sessionId ? { session_id: sessionId } : {}) }, { exitOnError: false });
    } catch (err) {
      throw new ImsgRefusal(err instanceof Error ? err.message : String(err), "REFUSED");
    }
  };
  return {
    async access() {
      await post("/cli/imsg/access", {});
    },
    async approveSend(message) {
      return await post("/cli/imsg/send", message);
    },
  };
}

/** Sent keys, one JSON file on this Mac; entries older than 30 days drop off. */
export function fileLedger(file = codecastPath("imsg-sent.json"), now = Date.now): SentLedger {
  const KEEP_MS = 30 * 86_400_000;
  const read = (): Record<string, number> => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      return {};
    }
  };
  const write = (rows: Record<string, number>) => {
    const fresh = Object.fromEntries(Object.entries(rows).filter(([, at]) => now() - at < KEEP_MS));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(fresh), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  return {
    has: (key) => key in read(),
    claim: (key) => write({ ...read(), [key]: now() }),
    release: (key) => {
      const rows = read();
      delete rows[key];
      write(rows);
    },
  };
}

/** The Messages service on this Mac, or the refusal that says how to turn it on. */
export async function localMessages(socketPath = defaultSocketPath()): Promise<MessagesBackend & { close(): void }> {
  if (process.platform !== "darwin") throw new ImsgRefusal("Messages lives on a Mac; this machine is not one", "NOT_MAC");
  if (!messagesEnabled()) throw new ImsgRefusal("Messages is off on this Mac. Your person turns it on here with: cast imsg enable", "NOT_ENABLED");
  try {
    return await connectMessages(socketPath, { requestTimeoutMs: 30_000 });
  } catch (err) {
    if (err instanceof ServiceUnavailable) {
      throw new ImsgRefusal("The Messages service is not running on this Mac. The codecast daemon starts it; check `cast imsg enable` shows every grant on, then retry.", "NO_SERVICE");
    }
    throw err;
  }
}

/** Run one verb on this Mac for a calling session. */
export async function runLocal(verb: ImsgVerb, args: ImsgArgs, o: { endpoint: Endpoint; session: string | null; socketPath?: string; ledger?: SentLedger }): Promise<any> {
  const opened: Array<MessagesBackend & { close(): void }> = [];
  try {
    return await runImsgVerb(verb, args, {
      backend: async () => {
        const b = await localMessages(o.socketPath);
        opened.push(b);
        return b;
      },
      gate: serverGate(o.endpoint, o.session),
      ledger: o.ledger ?? fileLedger(),
    });
  } finally {
    for (const b of opened) b.close();
  }
}
