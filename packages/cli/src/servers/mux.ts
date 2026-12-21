// The Convex clients the daemon reaches through `syncService.getClient()` and
// `getSubscriptionClient()`, when it holds more than one server.
//
// Most of what the daemon asks through them is about one session and goes to
// its server, with that server's token in place of the default's. Two feeds are
// about the machine, the messages waiting to be typed into local sessions and
// the permission answers, and every server has its own: those are asked of
// every server, each with its own token, and joined into the one list the
// daemon's handlers already take. The ids in a feed are remembered against the
// server that sent them, so the handler's answer (a status, a retry) goes back
// to the same one.
//
// A server that is not signed in, or refuses the machine's sign-in, is left
// out of the join with one log line. It never stops the others, and its error
// never reaches the daemon's own auth-failure path, which belongs to the
// default server.

import { isAuthError } from "../syncRefusals.js";
import { DEFAULT_SERVER } from "./rules.js";

/** The queries every server is asked, each with its own token. */
export const FEED_QUERIES = new Set(["pendingMessages:getPendingMessagesForDaemon", "permissions:getAllRespondedPermissions"]);

export type LaneAccess = {
  names: () => string[];
  client: (name: string) => { query: (...a: any[]) => Promise<any>; mutation: (...a: any[]) => Promise<any>; action?: (...a: any[]) => Promise<any> };
  subscription: (name: string) => {
    onUpdate: (name: any, args: any, cb: (v: any) => void, onError?: (e: unknown) => void) => () => void;
    connectionState: () => { isWebSocketConnected: boolean };
    subscribeToConnectionState: (cb: (cs: { isWebSocketConnected: boolean }) => void) => unknown;
  };
  token: (name: string) => string | undefined;
  userId: (name: string) => string | undefined;
  /** The server a call's arguments belong to (ledger, then default). Throws when they span two. */
  serverFor: (values: unknown[], what: string) => string;
  remember: (id: string, server: string) => void;
  /** The mode a server's stored entry carries (`full` when it carries none), null when it is not stored. Read on every feed update, so a switch applies with no restart. */
  mode: (name: string) => string | null;
  /** The server a conversation is pinned to, or undefined when none is. */
  owner: (conversationId: string) => string | undefined;
  isRejected: (name: string) => boolean;
  noteRejected: (name: string) => void;
  log: (line: string) => void;
  /** Call `cb` after the stored servers were read again and differ. Returns the way to stop. */
  onReload: (cb: () => void) => () => void;
  /** What a server's connection is made with (address, user, sign-in): a change means its subscriptions must be opened again. Undefined when it is no longer stored. */
  identity: (name: string) => string | undefined;
};

/** `args` as `server` takes them: its token for the default's, its user for the default's. The default server's args pass untouched. */
export function argsFor(access: LaneAccess, server: string, args: any): any {
  if (server === DEFAULT_SERVER || !args || typeof args !== "object") return args;
  const out = { ...args };
  if ("api_token" in out) out.api_token = access.token(server);
  if ("user_id" in out && out.user_id === access.userId(DEFAULT_SERVER)) out.user_id = access.userId(server);
  if ("spread_after" in out) delete out.spread_after;
  return out;
}

// A server name once (its feeds held), then `server:id` once per stray row.
const droppedRows = new Set<string>();

/**
 * What a server's feed may hand the daemon. A row for a conversation is for
 * that conversation's server only: one pinned to another server is dropped,
 * and so is one from an extra server for a conversation nobody has pinned to
 * it, so a server cannot type into a session it does not own by naming it. A
 * row that names a session (a permission answer) is held to the same rule.
 * The ids of the rows kept are remembered against the server that sent them
 * (a message, a file) so the answer goes back to it. A conversation id is never
 * remembered: only a pin says where a conversation's own calls go.
 *
 * Nothing passes from a server that is not stored in `full` mode right now (a
 * sync-only server, a mode this build does not know, or one removed since the
 * subscription or read began): its typed messages and its permission answers
 * would type into sessions and approve tool calls. Its rows are dropped whole,
 * remembered against nothing, by the mode as it is now.
 */
function note(access: LaneAccess, server: string, rows: unknown): unknown {
  if (server !== DEFAULT_SERVER && access.mode(server) !== "full") {
    if (!droppedRows.has(server)) {
      droppedRows.add(server);
      access.log(`[SERVERS] ${server}: its feeds are not read: it is not stored in full mode on this machine, so what it sends cannot type into or approve for a session`);
    }
    return [];
  }
  droppedRows.delete(server);
  if (!Array.isArray(rows)) return rows;
  const kept: unknown[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") { kept.push(row); continue; }
    const r = row as Record<string, unknown>;
    // Every field that names a conversation or a session: a permission row names only its session, a message its conversation.
    const stray = (["conversation_id", "session_id"] as const).find((field) => {
      const id = r[field];
      if (typeof id !== "string") return false;
      // A session no pin names yet belongs to the conversation the same row names, when that one is pinned.
      const owner = access.owner(id) ?? (field === "session_id" && typeof r.conversation_id === "string" ? access.owner(r.conversation_id) : undefined);
      if (!(owner ? owner !== server : server !== DEFAULT_SERVER)) return false;
      const key = `${server}:${id}`;
      if (!droppedRows.has(key)) {
        if (droppedRows.size > 1_000) droppedRows.clear();
        droppedRows.add(key);
        access.log(`[SERVERS] ${server}: a feed row for ${field === "session_id" ? "session" : "conversation"} ${id.slice(0, 12)} is dropped: it syncs to ${owner ?? "no server this machine pinned it to"}, not ${server}`);
      }
      return true;
    });
    if (stray) continue;
    if (typeof r._id === "string") access.remember(r._id, server);
    // A storage id is only good on the server that holds the file.
    for (const id of [r.image_storage_id, ...(Array.isArray(r.image_storage_ids) ? r.image_storage_ids : [])]) if (typeof id === "string") access.remember(id, server);
    if (server === DEFAULT_SERVER) { kept.push(row); continue; }
    const { spread_next: _next, ...rest } = r;
    kept.push(rest);
  }
  return kept;
}

export class MuxHttpClient {
  constructor(private readonly access: LaneAccess) {}

  private route(name: string, args: any): string {
    return this.access.serverFor([args], name);
  }

  async query(name: string, args: any, ...rest: any[]): Promise<any> {
    if (FEED_QUERIES.has(name)) return this.feed(name, args, rest);
    const server = this.route(name, args);
    return this.access.client(server).query(name, argsFor(this.access, server, args), ...rest);
  }

  async mutation(name: string, args: any, ...rest: any[]): Promise<any> {
    const server = this.route(name, args);
    return this.access.client(server).mutation(name, argsFor(this.access, server, args), ...rest);
  }

  async action(name: string, args: any, ...rest: any[]): Promise<any> {
    const server = this.route(name, args);
    const client = this.access.client(server);
    if (!client.action) throw new Error("this client has no actions");
    return client.action(name, argsFor(this.access, server, args), ...rest);
  }

  private async feed(name: string, args: any, rest: any[]): Promise<any> {
    const joined: unknown[] = [];
    let other: unknown;
    for (const server of this.access.names()) {
      if (server !== DEFAULT_SERVER && this.access.isRejected(server)) continue;
      try {
        const rows = await this.access.client(server).query(name, argsFor(this.access, server, args), ...rest);
        const noted = note(this.access, server, rows);
        if (Array.isArray(noted)) joined.push(...noted);
        else if (server === DEFAULT_SERVER) other = noted;
      } catch (err) {
        if (server === DEFAULT_SERVER) throw err;
        this.laneFailed(server, err);
      }
    }
    return joined.length === 0 && other !== undefined ? other : joined;
  }

  private laneFailed(server: string, err: unknown): void {
    if (isAuthError(err)) this.access.noteRejected(server);
    else this.access.log(`[SERVERS] ${server}: feed read failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const LANE_RETRY_MS = 30_000;

export class MuxSubscriptionClient {
  constructor(private readonly access: LaneAccess) {}

  connectionState() {
    return this.access.subscription(DEFAULT_SERVER).connectionState();
  }

  subscribeToConnectionState(cb: (cs: { isWebSocketConnected: boolean }) => void): unknown {
    return this.access.subscription(DEFAULT_SERVER).subscribeToConnectionState(cb);
  }

  onUpdate(name: any, args: any, cb: (v: any) => void, onError?: (e: unknown) => void): () => void {
    if (!FEED_QUERIES.has(name)) return this.access.subscription(DEFAULT_SERVER).onUpdate(name, args, cb, onError);
    const latest = new Map<string, unknown[]>();
    const unsubs = new Map<string, () => void>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    // What each server's subscription was opened with: a server stored under the same name with another address or sign-in is another subscription.
    const opened = new Map<string, string | undefined>();
    // Which opening a callback belongs to: reading a row's mode can reload the stored servers and stop or reopen its own lane.
    const live = new Map<string, object>();
    let closed = false;
    const publish = () => cb([...latest.values()].flat());
    const stop = (server: string): void => {
      clearTimeout(timers.get(server));
      timers.delete(server);
      try { unsubs.get(server)?.(); } catch { /* already gone */ }
      unsubs.delete(server);
      opened.delete(server);
      live.delete(server);
      latest.delete(server);
    };
    const open = (server: string): void => {
      if (closed) return;
      opened.set(server, this.access.identity(server));
      const mine = {};
      live.set(server, mine);
      try {
        const own = server === DEFAULT_SERVER;
        unsubs.set(server, this.access.subscription(server).onUpdate(name, argsFor(this.access, server, args), (rows: unknown) => {
          const noted = note(this.access, server, rows);
          if (live.get(server) !== mine) return;
          latest.set(server, Array.isArray(noted) ? noted : []);
          publish();
        }, own ? onError : (err: unknown) => retryLane(server, err)));
      } catch (err) {
        if (server === DEFAULT_SERVER) throw err;
        retryLane(server, err);
      }
    };
    const retryLane = (server: string, err: unknown): void => {
      try { unsubs.get(server)?.(); } catch { /* already gone */ }
      unsubs.delete(server);
      live.delete(server);
      latest.delete(server);
      if (isAuthError(err)) this.access.noteRejected(server);
      else this.access.log(`[SERVERS] ${server}: subscription to ${String(name)} failed: ${err instanceof Error ? err.message : String(err)}`);
      if (closed) return;
      const timer = setTimeout(() => {
        timers.delete(server);
        opened.delete(server);
        if (!this.access.isRejected(server) && this.access.names().includes(server)) open(server);
      }, LANE_RETRY_MS);
      timer.unref?.();
      timers.set(server, timer);
    };
    // The stored servers changed: close what was removed or signed in again, open what was added or is new.
    const follow = (): void => {
      if (closed) return;
      const want = this.access.names();
      let dropped = false;
      for (const server of [...opened.keys()]) {
        if (server === DEFAULT_SERVER || (want.includes(server) && opened.get(server) === this.access.identity(server))) continue;
        stop(server);
        dropped = true;
      }
      if (dropped) publish();
      for (const server of want) if (!opened.has(server) && (server === DEFAULT_SERVER || !this.access.isRejected(server))) open(server);
    };
    for (const server of this.access.names()) open(server);
    const off = this.access.onReload(follow);
    return () => {
      closed = true;
      off();
      for (const t of timers.values()) clearTimeout(t);
      for (const u of unsubs.values()) { try { u(); } catch { /* already gone */ } }
    };
  }
}
