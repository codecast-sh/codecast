/**
 * The daemon's watch on the person's Messages, for `cast trigger --on imessage`
 * (docs/proposals/personal-integrations.md section 3, "Events without a
 * mirror"). Every second it asks the local Messages service for rows after
 * its watermark and posts one envelope per new incoming text: the chat (its id
 * on this Mac and its guid), the sender's handle, the time and the message
 * guid. Never the text, attachment names or contact names: a woken session
 * reads the message live through `cast imsg read`.
 *
 * The daemon has no Full Disk Access, so it talks only to the service socket
 * (@platform/imsg/service), which the computer helper runs. A missing service
 * is quiet: logged once, tried again next tick. The watermark lives in
 * ~/.codecast/imsg-watch.json; the first start sets it at the archive's end, so
 * turning Messages on never replays history, and turning it off clears it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { ServiceUnavailable, type ServiceClient } from "@platform/imsg/service";
import { connectOurMessages, messagesSocketPath, PeerRefused, type OurMessagesOptions } from "./socket.js";
import { canonicalAddress, type Chat, type Message } from "@platform/imsg/messages";
import { codecastPath } from "../codecastDir.js";
import { messagesEnabled } from "./settings.js";

/** One new incoming text, as posted to /cli/imsg/event. No body, ever. */
export interface ImsgEnvelope {
  message_guid: string;
  chat_id: number;
  chat_guid: string;
  is_group: boolean;
  from: string;
  at: number;
}

export interface ImsgWatchOptions {
  /** Posts one envelope; throws when the server did not take it (the watermark then stays). */
  post: (envelope: ImsgEnvelope) => Promise<void>;
  socketPath?: string;
  /** The peer check (socket.ts); tests stand in for codesign. */
  verifyPeer?: OurMessagesOptions["verifyPeer"];
  peerPid?: OurMessagesOptions["peerPid"];
  stateFile?: string;
  /** Read each tick, so turning Messages on or off takes effect without a restart. */
  enabled?: () => boolean;
  pollMs?: number;
  log?: (line: string) => void;
  /** The clock the refusal backoff reads (tests). */
  now?: () => number;
}

export const IMSG_WATCH_PAGE = 100;
/** Ticks (about a second each) a row waits for its chat before it is skipped. */
export const MISSING_CHAT_TRIES = 10;
/**
 * After a refused peer the watch waits before checking again, doubling up to
 * the cap. Each check runs codesign and ps; at the 1s tick a process that sits
 * on the socket would otherwise keep them running nearly all the time.
 */
export const PEER_REFUSED_BACKOFF_MS = 5_000;
export const PEER_REFUSED_BACKOFF_MAX_MS = 5 * 60_000;
export const imsgWatchStatePath = (): string => codecastPath("imsg-watch.json");

/** The envelope for a row, or null when the row is not a new incoming text. */
export function envelopeFor(m: Message, chat: Pick<Chat, "guid" | "isGroup">): ImsgEnvelope | null {
  if (m.fromMe || m.event || !m.from) return null;
  return {
    message_guid: m.guid,
    chat_id: m.chatId,
    chat_guid: chat.guid,
    is_group: chat.isGroup,
    from: canonicalAddress(m.from) ?? m.from.trim().toLowerCase(),
    at: m.at,
  };
}

function readWatermark(file: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    return typeof raw?.afterId === "number" ? raw.afterId : null;
  } catch {
    return null;
  }
}

function writeWatermark(file: string, afterId: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ afterId }) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export interface ImsgWatch {
  /** One poll; exported so tests drive it without timers. */
  tick(): Promise<void>;
  stop(): void;
}

export function createImsgWatch(o: ImsgWatchOptions): ImsgWatch {
  const socketPath = o.socketPath ?? messagesSocketPath();
  const stateFile = o.stateFile ?? imsgWatchStatePath();
  const enabled = o.enabled ?? (() => messagesEnabled());
  const log = o.log ?? (() => {});
  let client: ServiceClient | null = null;
  let quietLogged = false;
  const now = o.now ?? Date.now;
  let refusedBackoffMs = 0;
  let nextPeerCheckAt = 0;
  const chats = new Map<number, Pick<Chat, "guid" | "isGroup">>();
  const missingChat = new Map<number, number>();

  const drop = () => {
    client?.close();
    client = null;
  };

  async function tick(): Promise<void> {
    if (!enabled()) {
      drop();
      // Off clears the watermark: turning it back on starts at the archive's end, never with a backlog.
      if (fs.existsSync(stateFile)) fs.rmSync(stateFile, { force: true });
      return;
    }
    if (!client) {
      if (now() < nextPeerCheckAt) return;
      let refused = "";
      let peerRefused = false;
      client = await connectOurMessages({ socketPath, verifyPeer: o.verifyPeer, peerPid: o.peerPid }).catch((err) => {
        if (err instanceof PeerRefused) {
          refused = err.message;
          peerRefused = true;
        } else if (!(err instanceof ServiceUnavailable)) refused = (err as Error).message;
        return null;
      });
      if (peerRefused) {
        refusedBackoffMs = Math.min(refusedBackoffMs ? refusedBackoffMs * 2 : PEER_REFUSED_BACKOFF_MS, PEER_REFUSED_BACKOFF_MAX_MS);
        nextPeerCheckAt = now() + refusedBackoffMs;
      } else {
        refusedBackoffMs = 0;
        nextPeerCheckAt = 0;
      }
      if (!client) {
        if (!quietLogged) log(`[IMSG] ${refused || `no Messages service on ${socketPath}`}; will keep trying`);
        quietLogged = true;
        return;
      }
      if (quietLogged) log("[IMSG] Messages service is up");
      quietLogged = false;
    }
    try {
      let afterId = readWatermark(stateFile);
      if (afterId === null) {
        afterId = await client.lastMessageId();
        writeWatermark(stateFile, afterId);
        log(`[IMSG] watching for new texts after archive row ${afterId}`);
        return;
      }
      const rows = await client.listMessages({ afterId, limit: IMSG_WATCH_PAGE });
      for (const m of rows) {
        let chat = chats.get(m.chatId);
        if (!chat) {
          const found = await client.getChat(m.chatId);
          if (found) chats.set(m.chatId, (chat = { guid: found.guid, isGroup: found.isGroup }));
        }
        if (!chat && !m.fromMe) {
          // The row can land before its chat row does: hold the watermark and
          // ask again next tick. A chat still missing after that many ticks is
          // gone, and the row is skipped out loud rather than stalling every text after it.
          const tries = (missingChat.get(m.id) ?? 0) + 1;
          if (tries < MISSING_CHAT_TRIES) {
            missingChat.set(m.id, tries);
            return;
          }
          log(`[IMSG] skipped archive row ${m.id}: its chat ${m.chatId} is not in the archive, so no trigger fires for it`);
        }
        missingChat.delete(m.id);
        const envelope = chat ? envelopeFor(m, chat) : null;
        if (envelope) {
          try {
            await o.post(envelope);
          } catch (e) {
            // The watermark stays at the last row the server took; this row goes again next tick.
            log(`[IMSG] posting a new-text event failed: ${(e as Error)?.message ?? e}`);
            return;
          }
        }
        afterId = m.id;
        writeWatermark(stateFile, afterId);
      }
    } catch (e) {
      log(`[IMSG] Messages service: ${(e as Error)?.message ?? e}`);
      drop();
    }
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void tick().finally(() => { running = false; });
  }, o.pollMs ?? 1000);
  timer.unref?.();

  return {
    tick,
    stop() {
      clearInterval(timer);
      drop();
    },
  };
}

/**
 * The daemon's watch: posts each envelope to /cli/imsg/event with this
 * machine's token. A row the server refuses as malformed is skipped, so it
 * cannot hold the watermark forever; any other failure keeps the row for the
 * next tick.
 */
export function startDaemonImsgWatch(o: { log: (line: string) => void; siteUrl: () => string | null | undefined; token: () => string | null | undefined }): ImsgWatch {
  return createImsgWatch({
    log: o.log,
    post: async (envelope) => {
      const siteUrl = o.siteUrl();
      const token = o.token();
      if (!siteUrl || !token) throw new Error("not signed in");
      const resp = await fetch(`${siteUrl}/cli/imsg/event`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ api_token: token, envelope }) });
      const data = await resp.json().catch(() => null);
      if (data?.code === "INVALID") return o.log(`[IMSG] server refused an envelope: ${data.error}`);
      if (!resp.ok || data?.error) throw new Error(data?.error ?? `/cli/imsg/event answered ${resp.status}`);
    },
  });
}
