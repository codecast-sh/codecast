// One SyncService per server, behind the one object the daemon already holds.
//
// The daemon threads a single `syncService` through every transcript, hook and
// command path. With more than one server that object becomes this router: it
// looks like a SyncService and sends each call to exactly one server's own
// SyncService, which holds that server's URL and that server's token and no
// other. A call goes where its session lives:
//
//  1. an id it names (a conversation, a session, a message or permission the
//     server handed out, a session id inside a transcript path) is looked up
//     in the ledger (ledger.ts), which never changes an entry;
//  2. a new session (createConversation) takes the server its folder's rule
//     names, else the default, and is pinned there before the call is made;
//  3. a call that names a folder takes that folder's rule's server;
//  4. anything else goes to the default server, as every call did before.
//
// A call that names sessions of two servers is refused. A call for a server
// this machine is not signed in to is refused, never sent to another server.
// Calls about the machine rather than a session (resources, browser tabs, the
// managed-session heartbeat, the list of live sessions) go to every server,
// each getting only its own sessions (filters.ts).
//
// Single-server machines never build this: boot.ts returns the plain
// SyncService when no server is stored.

import type { SyncService, CreateConversationParams } from "../syncService.js";
import { type ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, ServerConfigError, type ServerRule, folderIsRuled, matchServerRule } from "./rules.js";
import { filterResourceSnapshot, mergeResourceAnswers } from "./filters.js";
import { MuxHttpClient, MuxSubscriptionClient, type LaneAccess } from "./mux.js";

/** What the router needs to know about an extra server. The token is read when a service is first built, never kept here. */
export type LaneEntry = { name: string; url: string; userId?: string; teamId?: string; token: () => string | undefined };

export type RoutedSyncDeps = {
  /** The default server's service: config.json's convex_url and auth_token, exactly as before. */
  def: SyncService;
  defaultIdentity: { userId?: string; teamId?: string; token?: string };
  lanes: ReadonlyMap<string, LaneEntry>;
  rules: readonly ServerRule[];
  ledger: ServerLedger;
  /** A service for an extra server: its own URL, its own token. */
  make: (lane: LaneEntry) => SyncService;
  /** What stops the stored servers taking effect. While any, no folder a rule covers syncs at all. */
  problems?: readonly string[];
  log: (line: string) => void;
};

/** Methods that name a folder, and where: a new session in a ruled folder goes to that folder's server even when no id is known yet. */
const PATH_ARG: Record<string, (args: any[]) => string | undefined> = {
  updateProjectPath: (a) => a[1],
  setAvailableSkills: (a) => a[2],
  updateSessionId: (a) => a[2],
  ingestLocalRepo: (a) => a[0]?.root,
  noteFolderDrift: (a) => a[2],
  reportFolderDrift: (a) => a[0]?.dir,
  recordGitActivity: (a) => a[0]?.root,
};

/** Fields of an argument object that can hold an id or a path worth looking up; long text (a message body) is never scanned. */
const SCAN_MAX = 600;
const SCAN_LIST = 200;

export class RoutedSync {
  private readonly services = new Map<string, SyncService>();
  private mux?: MuxHttpClient;
  private subs?: MuxSubscriptionClient;
  private readonly proxy: SyncService;
  private echoes: Parameters<SyncService["setDeliveryEchoes"]>[0] = null;
  private readonly rejected = new Set<string>();

  constructor(private readonly deps: RoutedSyncDeps) {
    this.services.set(DEFAULT_SERVER, deps.def);
    this.proxy = new Proxy(deps.def, { get: (_t, prop) => this.member(prop) }) as SyncService;
  }

  /** The object the daemon holds in place of its SyncService. */
  asSyncService(): SyncService {
    return this.proxy;
  }

  get ledger(): ServerLedger {
    return this.deps.ledger;
  }

  /** The folder rules in force. */
  rules(): readonly ServerRule[] {
    return this.deps.rules;
  }

  /** Whether the stored servers cannot take effect: every folder a rule covers is held back from every server. */
  held(): boolean {
    return (this.deps.problems?.length ?? 0) > 0;
  }

  /** Names of the extra servers this machine is configured for. */
  laneNames(): string[] {
    return [...this.deps.lanes.keys()];
  }

  /** Every server's name, the default first. */
  serverNames(): string[] {
    return [DEFAULT_SERVER, ...this.laneNames()];
  }

  laneEntry(name: string): LaneEntry | undefined {
    return this.deps.lanes.get(name);
  }

  /** A server's own service: its URL and its token and no other. Throws when the machine is not signed in to it. */
  service(name: string): SyncService {
    const hit = this.services.get(name);
    if (hit) return hit;
    const lane = this.deps.lanes.get(name);
    if (!lane) throw new ServerConfigError(`server ${name} is not configured on this machine (cast server ls), and its sessions are not sent anywhere else`);
    if (!lane.token()) throw new ServerConfigError(`this machine is not signed in to server ${name}: run cast server login ${name}`);
    const svc = this.deps.make(lane);
    if (this.echoes) svc.setDeliveryEchoes(this.echoes);
    svc.setTokenRejectionHooks({ rejected: () => this.noteRejected(name), blocked: () => this.rejected.has(name) });
    this.services.set(name, svc);
    return svc;
  }

  /** Whether a server's token was refused and no call has succeeded since. A refusal here never stops the other servers. */
  noteRejected(name: string): void {
    if (!this.rejected.has(name)) this.deps.log(`[SERVERS] ${name} refused this machine's sign-in: its sessions wait, other servers go on (cast server login ${name})`);
    this.rejected.add(name);
  }

  noteAccepted(name: string): void {
    this.rejected.delete(name);
  }

  isRejected(name: string): boolean {
    return this.rejected.has(name);
  }

  /** The token a server's own requests carry, or undefined for the default (its own service holds that). */
  tokenOf(name: string): string | undefined {
    return name === DEFAULT_SERVER ? this.deps.defaultIdentity.token : this.deps.lanes.get(name)?.token();
  }

  /** The server a set of values (ids, a folder) belongs to. Refuses a set that spans two servers. */
  serverFor(values: readonly unknown[], method: string, folder?: string): string {
    const found = new Set<string>();
    for (const v of values) {
      if (typeof v !== "string" || v.length === 0 || v.length > SCAN_MAX) continue;
      const hit = this.deps.ledger.serverOf(v);
      if (hit) found.add(hit);
    }
    if (found.size > 1) throw new ServerConfigError(`${method} names sessions on two servers (${[...found].join(" and ")}): one session syncs to one server, so it is refused`);
    if (found.size === 1) return [...found][0];
    const rule = matchServerRule(this.deps.rules, folder);
    return rule?.server ?? DEFAULT_SERVER;
  }

  /** Where a new session goes: the server it is already pinned to, its parent's, else its folder's rule, else the default. */
  serverForNewSession(params: { sessionId: string; projectPath?: string; parentConversationId?: string }): string {
    const pinned = this.deps.ledger.serverOfSession(params.sessionId);
    if (pinned) return pinned;
    const parent = params.parentConversationId ? this.deps.ledger.serverOfConversation(params.parentConversationId) : undefined;
    if (parent) return parent;
    if (this.deps.problems?.length && folderIsRuled(this.deps.rules, params.projectPath)) {
      throw new ServerConfigError(`${params.projectPath} is under a server rule, and the server rules cannot be applied (${this.deps.problems[0]}). Its sessions wait until it is fixed: cast server ls`);
    }
    return matchServerRule(this.deps.rules, params.projectPath)?.server ?? DEFAULT_SERVER;
  }

  /** The strings of a call's arguments that could be an id or a path: bare strings, strings in a list, and the string fields of an argument object. */
  private ids(args: readonly unknown[]): string[] {
    const out: string[] = [];
    const push = (v: unknown) => { if (typeof v === "string") out.push(v); };
    for (const a of args) {
      if (typeof a === "string") out.push(a);
      else if (Array.isArray(a)) a.slice(0, SCAN_LIST).forEach(push);
      else if (a && typeof a === "object") for (const v of Object.values(a)) Array.isArray(v) ? v.slice(0, SCAN_LIST).forEach(push) : push(v);
    }
    return out;
  }

  /** `args` as the lane's server should receive them: this machine's default identity swapped for the lane's, top-level fields only. */
  private asLane(name: string, args: any[]): any[] {
    if (name === DEFAULT_SERVER) return args;
    const lane = this.deps.lanes.get(name)!;
    const d = this.deps.defaultIdentity;
    return args.map((a) => {
      if (!a || typeof a !== "object" || Array.isArray(a)) return a;
      const out: Record<string, unknown> = { ...a };
      for (const [key, mine, theirs] of [["userId", d.userId, lane.userId], ["user_id", d.userId, lane.userId], ["teamId", d.teamId, lane.teamId], ["team_id", d.teamId, lane.teamId], ["api_token", d.token, lane.token()]] as const) {
        if (key in out && out[key] !== undefined && mine !== undefined && out[key] === mine) out[key] = theirs;
      }
      return out;
    });
  }

  /** What the daemon's code sees as a member of its SyncService. */
  private member(prop: string | symbol): unknown {
    const def = this.deps.def as unknown as Record<string | symbol, unknown>;
    if (typeof prop === "symbol" || typeof def[prop] !== "function") return def[prop as string];
    switch (prop) {
      case "createConversation": return (p: CreateConversationParams) => this.createConversation(p);
      case "getClient": return () => (this.mux ??= new MuxHttpClient(this.laneAccess()));
      case "getSubscriptionClient": return () => (this.subs ??= new MuxSubscriptionClient(this.laneAccess()));
      case "setDeliveryEchoes": return (l: Parameters<SyncService["setDeliveryEchoes"]>[0]) => { this.echoes = l; for (const s of this.services.values()) s.setDeliveryEchoes(l); };
      case "setTokenRejectionHooks": return (h: Parameters<SyncService["setTokenRejectionHooks"]>[0]) => this.deps.def.setTokenRejectionHooks(h);
      case "reportMachineResources": return (snapshot: Parameters<SyncService["reportMachineResources"]>[0]) => this.reportResources(snapshot);
      case "heartbeatManagedSessionsBatch": return (items: Array<{ session_id: string }>) => this.splitCall("heartbeatManagedSessionsBatch", items, (i) => i.session_id, [], (parts) => mergeBeat(parts));
      case "reportBrowserTabs": return (items: Array<{ session_id?: string; conversation_id?: string }>) => this.splitCall("reportBrowserTabs", items, (i) => i.session_id ?? i.conversation_id, [], () => undefined, true);
      case "recordTreeSnapshots": return (rows: Array<{ conversation_id: string }>) => this.splitCall("recordTreeSnapshots", rows, (r) => r.conversation_id, [], (parts) => parts.reduce((n, p) => (p ? { written: (n?.written ?? 0) + p.written } : n), null as { written: number } | null));
      case "localMirrorActivity": return (ids: string[]) => this.splitCall("localMirrorActivity", ids, (i) => i, [], (parts) => parts.flat());
      case "getMessageCountsForReconciliation": return (sessionIds: string[], hints: Array<{ session_id: string }> = []) => this.reconcileCounts(sessionIds, hints);
      case "listManagedSessions": return () => this.unionCall("listManagedSessions");
      case "liveSessionsOnThisDevice": return () => this.unionCall("liveSessionsOnThisDevice");
      default: return (...args: any[]) => this.keyed(String(prop), args);
    }
  }

  private laneAccess(): LaneAccess {
    return {
      names: () => this.serverNames(),
      client: (name) => this.service(name).getClient(),
      subscription: (name) => this.service(name).getSubscriptionClient(),
      token: (name) => this.tokenOf(name),
      userId: (name) => (name === DEFAULT_SERVER ? this.deps.defaultIdentity.userId : this.deps.lanes.get(name)?.userId),
      serverFor: (values, what) => this.serverFor(this.ids(values), what),
      remember: (id, name) => this.deps.ledger.remember(id, name),
      isRejected: (name) => this.isRejected(name),
      noteRejected: (name) => this.noteRejected(name),
      log: this.deps.log,
    };
  }

  private keyed(method: string, args: any[]): unknown {
    try {
      const pathOf = PATH_ARG[method];
      const name = this.serverFor(this.ids(args), method, pathOf?.(args));
      const svc = this.service(name);
      const call = (svc as any)[method].bind(svc);
      const result = call(...this.asLane(name, args));
      if (method === "updateSessionId" || method === "registerManagedSession") return this.pinAfter(method, args, result);
      return result;
    } catch (err) {
      // A refusal reaches the caller the way the method's own failures do: a rejection for an async method.
      if ((this.deps.def as any)[method]?.constructor?.name === "AsyncFunction") return Promise.reject(err);
      throw err;
    }
  }

  /** A call that binds a session to a conversation records the pair on the conversation's server. */
  private pinAfter(method: string, args: any[], result: unknown): unknown {
    const [sessionId, conversationId] = method === "updateSessionId" ? [args[1], args[0]] : [args[0], args[3]];
    if (typeof sessionId === "string" && typeof conversationId === "string") {
      const server = this.deps.ledger.serverOfConversation(conversationId) ?? this.deps.ledger.serverOf(conversationId);
      if (server) this.deps.ledger.pin(sessionId, conversationId, server);
    }
    return result;
  }

  private async createConversation(params: CreateConversationParams): Promise<string> {
    const name = this.serverForNewSession(params);
    // Pinned before the call: a session whose first attempt fails still never moves.
    const pinned = this.deps.ledger.pin(params.sessionId, undefined, name);
    const svc = this.service(pinned);
    const [sent] = this.asLane(pinned, [params]);
    const conversationId = await svc.createConversation(sent as CreateConversationParams);
    this.deps.ledger.pin(params.sessionId, conversationId, pinned);
    return conversationId;
  }

  /** A per-session batch: each server gets its own items. `everyServer` calls a server even with none (a report that replaces a set). */
  private async splitCall<T>(method: string, items: T[], keyOf: (item: T) => string | undefined, extra: unknown[], merge: (parts: any[]) => unknown, everyServer = false): Promise<unknown> {
    const buckets = new Map<string, T[]>();
    for (const item of items) {
      const key = keyOf(item);
      const owner = (key ? this.deps.ledger.serverOf(key) : undefined) ?? DEFAULT_SERVER;
      buckets.set(owner, [...(buckets.get(owner) ?? []), item]);
    }
    if (everyServer) for (const n of this.serverNames()) if (!buckets.has(n)) buckets.set(n, []);
    const parts: unknown[] = [];
    for (const [name, part] of buckets) {
      try {
        const svc = this.service(name);
        parts.push(await (svc as any)[method](part, ...extra));
      } catch (err) {
        if (name === DEFAULT_SERVER) throw err;
        this.deps.log(`[SERVERS] ${method} for ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return merge(parts);
  }

  private async reconcileCounts(sessionIds: string[], hints: Array<{ session_id: string }>): Promise<unknown[]> {
    const out: unknown[] = [];
    const owner = (id: string) => this.deps.ledger.serverOf(id) ?? DEFAULT_SERVER;
    for (const name of this.serverNames()) {
      const mine = sessionIds.filter((id) => owner(id) === name);
      if (mine.length === 0) continue;
      try {
        const rows = await this.service(name).getMessageCountsForReconciliation(mine, hints.filter((h) => owner(h.session_id) === name) as any);
        out.push(...rows);
      } catch (err) {
        if (name === DEFAULT_SERVER) throw err;
        this.deps.log(`[SERVERS] message counts for ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return out;
  }

  /** A read of what this machine has on every server, joined. A server that cannot be reached adds nothing; the default's failure is the caller's, as before. */
  private async unionCall(method: "listManagedSessions" | "liveSessionsOnThisDevice"): Promise<unknown[] | null> {
    let all: unknown[] | null = null;
    for (const name of this.serverNames()) {
      try {
        const rows = (await (this.service(name) as any)[method]()) as unknown[] | null;
        if (rows) all = [...(all ?? []), ...rows];
      } catch (err) {
        if (name === DEFAULT_SERVER) throw err;
      }
    }
    return all;
  }

  /** The machine's resource report: every server gets the machine's totals and only its own sessions' processes. */
  private async reportResources(snapshot: Parameters<SyncService["reportMachineResources"]>[0]): ReturnType<SyncService["reportMachineResources"]> {
    const answers: Array<Awaited<ReturnType<SyncService["reportMachineResources"]>>> = [];
    for (const name of this.serverNames()) {
      try {
        const mine = filterResourceSnapshot(snapshot, (id) => this.deps.ledger.serverOf(id) ?? DEFAULT_SERVER, name);
        answers.push(await this.service(name).reportMachineResources(mine));
      } catch (err) {
        if (name === DEFAULT_SERVER) throw err;
        this.deps.log(`[SERVERS] resource report for ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return mergeResourceAnswers(answers);
  }
}

function mergeBeat(parts: Array<{ updated: number; unknown?: string[] } | undefined>): { updated: number; unknown?: string[] } | undefined {
  const real = parts.filter(Boolean) as Array<{ updated: number; unknown?: string[] }>;
  if (real.length === 0) return undefined;
  const unknown = real.flatMap((p) => p.unknown ?? []);
  return { updated: real.reduce((n, p) => n + p.updated, 0), ...(unknown.length ? { unknown } : {}) };
}
