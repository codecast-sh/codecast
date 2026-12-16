/**
 * Where a `cast imsg` verb runs, and what it runs with. On the person's Mac
 * with Messages on, it runs here against the local service; on a cloud host
 * it is routed to the person's Mac over the laptop link (imsg/remote.ts),
 * which runs the same runImsgVerb with the calling session's id.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ServiceUnavailable } from "@platform/imsg/service";
import { connectOurMessages, messagesSocketPath, PeerRefused, type OurMessagesOptions } from "./socket.js";
import type { MessagesBackend } from "@platform/imsg/messages";
import { apiPost, type PublishDeps } from "../castApi.js";
import { codecastPath } from "../codecastDir.js";
import { messagesEnabled } from "./settings.js";
import { readImsgWriteToken } from "./writeToken.js";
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

/**
 * Sent keys on this Mac, one empty file per key in ~/.codecast/imsg-sent: an
 * exclusive create is the claim, so two sends racing on one approval cannot
 * both win. Keys older than 30 days are swept on each claim.
 */
export function fileLedger(dir = codecastPath("imsg-sent"), now = Date.now): SentLedger {
  const KEEP_MS = 30 * 86_400_000;
  return {
    claim(key) {
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(key)) throw new ImsgRefusal("the server sent a malformed send key", "INVALID");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      try {
        fs.closeSync(fs.openSync(path.join(dir, key), "wx", 0o600));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw err;
      }
      for (const name of fs.readdirSync(dir)) {
        try {
          if (now() - fs.statSync(path.join(dir, name)).mtimeMs > KEEP_MS) fs.rmSync(path.join(dir, name), { force: true });
        } catch {
          // gone already
        }
      }
      return true;
    },
  };
}

/** The Messages service on this Mac, or the refusal that says how to turn it on. */
export async function localMessages(socketPath = messagesSocketPath(), peer: Pick<OurMessagesOptions, "verifyPeer" | "peerPid"> = {}): Promise<MessagesBackend & { close(): void }> {
  if (process.platform !== "darwin") throw new ImsgRefusal("Messages lives on a Mac; this machine is not one", "NOT_MAC");
  if (!messagesEnabled()) throw new ImsgRefusal("Messages is off on this Mac. Your person turns it on here with: cast imsg enable", "NOT_ENABLED");
  try {
    const writeToken = readImsgWriteToken();
    return await connectOurMessages({ socketPath, requestTimeoutMs: 30_000, ...peer, ...(writeToken ? { writeToken } : {}) });
  } catch (err) {
    if (err instanceof PeerRefused) throw new ImsgRefusal(err.message, "NOT_OUR_SERVICE");
    if (err instanceof ServiceUnavailable) {
      throw new ImsgRefusal("The Messages service is not running on this Mac. The codecast daemon starts it; check `cast imsg enable` shows every grant on, then retry.", "NO_SERVICE");
    }
    throw err;
  }
}

/** Run one verb on this Mac for a calling session. */
export async function runLocal(verb: ImsgVerb, args: ImsgArgs, o: { endpoint: Endpoint; session: string | null; socketPath?: string; ledger?: SentLedger } & Pick<OurMessagesOptions, "verifyPeer" | "peerPid">): Promise<any> {
  // The server refuses a call naming no session too; this says it without the round trip.
  if (!o.session) throw new ImsgRefusal("cast imsg runs only inside a codecast session nobody but you can read, and this shell is in none", "NEEDS_SESSION");
  const opened: Array<MessagesBackend & { close(): void }> = [];
  try {
    return await runImsgVerb(verb, args, {
      backend: async () => {
        const b = await localMessages(o.socketPath, { verifyPeer: o.verifyPeer, peerPid: o.peerPid });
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
