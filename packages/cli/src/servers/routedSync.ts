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
//     in the ledger (ledger.ts), which never changes an entry. Only what is
//     typed as an id counts: a field named like one (conversationId,
//     session_id, messageId), a bare argument that is not free text, and a
//     path where the call names a transcript. A title or a message that
//     happens to mention a session id routes nothing;
//  2. a new session (createConversation) takes the server its folder's rule
//     names, else the default, and is pinned there before the call is made;
//  3. a call that names a folder and no pinned id takes that folder's rule's
//     server. A pinned id always wins over a path argument;
//  4. anything else goes to the default server, as every call did before.
//
// A call that names sessions of two servers is refused. A call for a server
// this machine is not signed in to is refused, never sent to another server.
// Calls about the machine rather than a session (resources, browser tabs, the
// managed-session heartbeat, the list of live sessions) go to every server,
// each getting only its own sessions (filters.ts).
//
// The rules, the servers and the lanes are read from servers.json again when
// the file changes (a stat on use, at most once a second), so a rule added
// while the daemon runs governs the next new session and a pinned session
// never moves. Single-server machines never build this: boot.ts returns the
// plain SyncService when no server is stored and no session is pinned to one.

import type { SyncService, CreateConversationParams } from "../syncService.js";
import { type ServerLedger } from "./ledger.js";
import { DEFAULT_SERVER, ServerConfigError, type ServerRule, canonicalFolder, drivesMachine, folderIsRuled, matchServerRule, resolveServerForFolder } from "./rules.js";
import { filterResourceSnapshot, heldProjectInfo, mergeResourceAnswers, type LocalRecord, type ServerResourceAnswer } from "./filters.js";
import { CLAUDE_PROFILE_MEMO, CODEX_PROFILE_MEMO, OPENCODE_PROFILE_MEMO, memoProfileOf } from "../profileShared.js";
import { MuxHttpClient, MuxSubscriptionClient, type LaneAccess } from "./mux.js";
import { makeScope } from "./scope.js";
import { sharedCategories } from "./share.js";
import { shareResources } from "./shareOut.js";

/** What the router needs to know about an extra server. The token is read when a service is first built, never kept here. */
export type LaneEntry = { name: string; url: string; userId?: string; teamId?: string; /** The server's own web address, when stored. */ webUrl?: string; /** Where its HTTP calls go (site.ts), undefined when none can be told. */ site?: string; /** What it may have this machine do (store.ts StoredServer.mode): absent is full, `sync-only` runs no command but version, anything else holds its commands. */ mode?: string; /** What it is shared of this machine (store.ts StoredServer.share, share.ts): absent is the default, the resource report alone. */ share?: readonly string[]; token: () => string | undefined; /** Every form of the token a transcript could hold, for redaction. */ secrets?: () => string[] };

/** What the stored servers say right now: the rules, the lanes, and whether they can take effect. */
export type RuleState = {
  rules: readonly ServerRule[];
  lanes: ReadonlyMap<string, LaneEntry>;
  /** What stops the stored servers taking effect. While any, no folder a rule covers syncs at all. */
  problems: readonly string[];
  /** The rules cannot be known (servers.json cannot be read): nothing is sent for a session no ledger line names. */
  heldAll: boolean;
  /** Every form of every stored sign-in, for redaction, whether or not the store can take effect: a token still on disk is still a secret. Absent, the lanes' own. */
  secrets?: () => string[];
};

/** Where the rules come from, so a change to the file is seen while the daemon runs. */
export type RuleSource = {
  /** A cheap fingerprint of the file (a stat): a change means `load` is worth calling. */
  stamp: () => string;
  load: () => RuleState;
};

const RELOAD_CHECK_MS = 1_000;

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
  /** The rules cannot be known: see RuleState. */
  heldAll?: boolean;
  /** What redaction hides: see RuleState. */
  secrets?: () => string[];
  /** Read again when the file changes; absent, the rules above stay as they are. */
  source?: RuleSource;
  /** The file's fingerprint taken before the rules above were read, so a change in between is still seen. */
  stamp?: string;
  /** How often the file is looked at, at most. */
  reloadCheckMs?: number;
  log: (line: string) => void;
};

/** Methods that name a folder, and where: a new session in a ruled folder goes to that folder's server even when no id is known yet. */
export const PATH_ARG: Record<string, (args: any[]) => string | undefined> = {
  updateProjectPath: (a) => a[1],
  setAvailableSkills: (a) => a[2],
  updateSessionId: (a) => a[2],
  ingestLocalRepo: (a) => a[0]?.root,
  noteFolderDrift: (a) => a[2],
  reportFolderDrift: (a) => a[0]?.dir,
  recordGitActivity: (a) => a[0]?.root,
};

/** Arguments that are a file path naming a transcript, where the session's id sits inside the path. */
export const TRANSCRIPT_ARG: Record<string, readonly number[]> = { getSyncCursor: [0] };

/** Bare arguments that are free text, never an id: a title, a message body, an error, a path, a client id. */
export const FREE_TEXT_ARG: Record<string, readonly number[]> = {
  updateTitle: [1],
  updateAgentTitle: [1],
  enqueueUserMessage: [1, 2],
  sendMessageToSession: [1, 3],
  setSessionError: [1],
  setAvailableSkills: [1, 2],
  updateProjectPath: [1, 2, 3],
  updateSessionId: [2, 3, 4],
  isWorktreeShared: [1],
  noteFolderDrift: [2],
  reportCloudPlacementFailure: [1, 2],
  updateTaskStatus: [0, 1],
  getPlanSnippet: [0],
};

/**
 * What a call about one session answers, in place of its server, when that
 * server may not drive this machine (rules.ts drivesMachine): the daemon acts on
 * these answers (it pastes a claimed message, it presses a key for a decision, it
 * lets a rule approve a call, it waits on a card, it releases a worktree that
 * nobody shares), so a sync-only server's are never asked for. The feeds are held
 * in mux.ts.
 */
const WHEN_HELD: Record<string, (server: string) => unknown> = {
  claimPendingMessageForDelivery: () => null,
  getPermissionDecision: () => null,
  checkPermission: () => ({ action: "ask" }),
  createSessionNotification: () => undefined,
  // Who else is live in a worktree, as the server says: a sync-only server's "nobody" would let a teardown release a folder another session works in.
  isWorktreeShared: () => true,
  // The account a held server pins for a resume: none is named, the machine picks as for a session with no pin.
  pinForResume: () => null,
  createPermissionRequest: (server) => Promise.reject(new ServerConfigError(`server ${server} is sync-only (or in a mode this build does not know) on this machine, so nobody there can answer a permission card: the prompt stays in the terminal`)),
};

/**
 * What a call about one session answers when its server may not drive this
 * machine and the call still goes there: the answer is kept, less the fields
 * the daemon would act on to stop, reap, park, refuse to resurrect or release
 * something for the server's operator. The lifecycle's inbox marks are what a
 * Kill, Stash or Dismiss on that server writes, so they read as unknown
 * (hideStateKnown false, the degraded answer the daemon already handles), and a
 * row's account pin names no account. A Kill writes `status = "completed"` as
 * well as the mark, and the daemon reads "completed" as a kill too
 * (isConversationRetired), so that status reads as unknown (null) as well: the
 * crash revive is not stopped by it. Every other field (hasPendingMessages,
 * loopState, agentType, pinned, any other status) only keeps this machine from
 * acting, or is this machine's own.
 */
const WHEN_HELD_ANSWER: Record<string, (answer: any, local: LocalRecord, conversationId: string | undefined) => unknown> = {
  getConversationLifecycle: (a) => a && { ...a, status: a.status === "completed" ? null : a.status, inboxKilledAt: null, inboxStashedAt: null, inboxDismissedAt: null, inboxClosedAt: null, closed: false, hideStateKnown: false, source: "status-fallback" },
  getProjectInfo: (a, local) => heldProjectInfo(a, local),
};

/** Of the held methods, those that are held only for some arguments: a notification is held only when it announces a permission card nobody can answer. */
const HELD_ONLY: Record<string, (args: any[]) => boolean> = {
  createSessionNotification: (args) => args[0]?.type === "permission_request",
};

/** A field of an argument object that holds an id: `conversationId`, `session_id`, `_id`, `messageIds`, `storageId`. */
const ID_FIELD = /(?:^|_)ids?$|Ids?$/;
/** A field of an argument object that holds a transcript path. */
const TRANSCRIPT_FIELD = /^(?:file_?path|transcript_?path|jsonl_?path)$/i;

const SCAN_MAX = 600;
const SCAN_LIST = 200;

/** The ids and transcript paths a call names, and nothing else. */
export function namedBy(method: string, args: readonly unknown[]): { ids: string[]; paths: string[] } {
  const ids: string[] = [];
  const paths: string[] = [];
  const idLike = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= SCAN_MAX;
  const free = FREE_TEXT_ARG[method] ?? [];
  const transcript = TRANSCRIPT_ARG[method] ?? [];
  args.forEach((a, i) => {
    if (typeof a === "string") {
      if (transcript.includes(i)) { if (a.length <= SCAN_MAX * 4) paths.push(a); } else if (!free.includes(i) && idLike(a)) ids.push(a);
    } else if (Array.isArray(a)) {
      a.slice(0, SCAN_LIST).forEach((v) => idLike(v) && ids.push(v));
    } else if (a && typeof a === "object") {
      for (const [key, v] of Object.entries(a)) {
        if (ID_FIELD.test(key)) (Array.isArray(v) ? v.slice(0, SCAN_LIST) : [v]).forEach((x) => idLike(x) && ids.push(x));
        else if (TRANSCRIPT_FIELD.test(key) && typeof v === "string") paths.push(v);
      }
    }
  });
  return { ids, paths };
}

export class RoutedSync {
  private readonly services = new Map<string, SyncService>();
  private mux?: MuxHttpClient;
  private subs?: MuxSubscriptionClient;
  private readonly proxy: SyncService;
  private echoes: Parameters<SyncService["setDeliveryEchoes"]>[0] = null;
  private readonly rejected = new Set<string>();
  private readonly skippedTasks = new Set<string>();
  /** Closes a service's subscription socket if one was opened, by server name. */
  private readonly sockets = new Map<string, () => void>();
  private state: RuleState;
  private stamp: string;
  private checkedAt = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly deps: RoutedSyncDeps) {
    this.services.set(DEFAULT_SERVER, deps.def);
    this.state = { rules: deps.rules, lanes: deps.lanes, problems: deps.problems ?? [], heldAll: deps.heldAll === true, secrets: deps.secrets };
    this.stamp = deps.stamp ?? "";
    this.proxy = new Proxy(deps.def, { get: (_t, prop) => this.member(prop) }) as SyncService;
  }

  /**
   * Read servers.json again when it has changed since the rules in force were
   * read. A stat at most once a second, so it is cheap enough to ask before
   * every decision. A server whose address or sign-in changed gets a fresh
   * service, one that was removed loses its service, and whoever watches the
   * lanes is told. Sessions already pinned never move: the ledger is not read
   * from this file.
   */
  private refresh(): void {
    const source = this.deps.source;
    if (!source) return;
    const now = Date.now();
    if (now - this.checkedAt < (this.deps.reloadCheckMs ?? RELOAD_CHECK_MS)) return;
    this.checkedAt = now;
    let stamp: string;
    try { stamp = source.stamp(); } catch { return; }
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    const next = source.load();
    const was = this.state.lanes;
    const retired: Array<() => void> = [];
    for (const name of [...this.services.keys()]) {
      if (name === DEFAULT_SERVER) continue;
      const before = was.get(name);
      const after = next.lanes.get(name);
      if (after && before && before.url === after.url && before.token() === after.token() && before.userId === after.userId) continue;
      this.services.delete(name);
      this.rejected.delete(name);
      const close = this.sockets.get(name);
      if (close) retired.push(close);
      this.sockets.delete(name);
    }
    this.state = next;
    this.deps.log(`[SERVERS] servers.json changed: ${next.lanes.size} extra server(s), ${next.rules.length} folder rule(s)${next.heldAll ? ", unreadable: folders are held" : next.problems.length ? `, ${next.problems[0]}` : ""}`);
    for (const listener of [...this.listeners]) {
      try { listener(); } catch (err) { this.deps.log(`[SERVERS] reload listener failed: ${err instanceof Error ? err.message : String(err)}`); }
    }
    // After the listeners have let go of their subscriptions: a server that was removed or signed in again keeps no open connection on the old sign-in.
    for (const close of retired) close();
  }

  /** Call `listener` after servers.json is read again and differs. Returns the way to stop. */
  onReload(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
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
    this.refresh();
    return this.state.rules;
  }

  /** Whether the stored servers cannot take effect: every folder a rule covers is held back from every server. */
  held(): boolean {
    this.refresh();
    return this.state.problems.length > 0;
  }

  /** Whether the rules cannot be known at all: every session no ledger line names is held back from every server. */
  heldAll(): boolean {
    this.refresh();
    return this.state.heldAll || this.deps.ledger.unreadable !== undefined;
  }

  /** The first thing stopping the stored servers taking effect, or undefined. */
  problem(): string | undefined {
    this.refresh();
    return this.state.problems[0] ?? this.deps.ledger.unreadable;
  }

  /** Names of the extra servers this machine is configured for. */
  laneNames(): string[] {
    this.refresh();
    return [...this.state.lanes.keys()];
  }

  /** Every server's name, the default first. */
  serverNames(): string[] {
    return [DEFAULT_SERVER, ...this.laneNames()];
  }

  laneEntry(name: string): LaneEntry | undefined {
    this.refresh();
    return this.state.lanes.get(name);
  }

  /** Every form of every stored extra server's token, for redaction of transcripts: those of a file that cannot take effect too. */
  secrets(): string[] {
    this.refresh();
    return this.state.secrets?.() ?? [...this.state.lanes.values()].flatMap((lane) => lane.secrets?.() ?? []);
  }

  /** A server's own service: its URL and its token and no other. Throws when the machine is not signed in to it. */
  service(name: string): SyncService {
    this.refresh();
    const hit = this.services.get(name);
    if (hit) return hit;
    const lane = this.state.lanes.get(name);
    if (!lane) throw new ServerConfigError(`server ${name} is not configured on this machine (cast server ls), and its sessions are not sent anywhere else`);
    if (!lane.token()) throw new ServerConfigError(`this machine is not signed in to server ${name}: run cast server login ${name}`);
    const svc = this.deps.make(lane);
    if (this.echoes) svc.setDeliveryEchoes(this.echoes);
    svc.setTokenRejectionHooks({ rejected: () => this.noteRejected(name), blocked: () => this.rejected.has(name) });
    // Whoever opens the service's subscription socket (the feeds, the lane's commands), it is closed with the service.
    if (typeof svc.getSubscriptionClient === "function") {
      const openSocket = svc.getSubscriptionClient.bind(svc);
      let socket: ReturnType<typeof openSocket> | undefined;
      svc.getSubscriptionClient = () => (socket ??= openSocket());
      this.sockets.set(name, () => { void Promise.resolve(socket?.close()).catch(() => {}); });
    }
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
    return name === DEFAULT_SERVER ? this.deps.defaultIdentity.token : this.laneEntry(name)?.token();
  }

  /**
   * The server a call's ids, transcript paths and folder belong to. A pinned id
   * decides, and a call that names pinned ids on two servers is refused. With
   * none pinned, the folder's rule decides (the default when it names none).
   */
  serverFor(ids: readonly string[], method: string, folder?: string, paths: readonly string[] = []): string {
    const found = new Set<string>();
    for (const v of ids) {
      const hit = this.deps.ledger.serverOf(v) ?? this.deps.ledger.serverOfFeed(v);
      if (hit) found.add(hit);
    }
    for (const v of paths) {
      const hit = this.deps.ledger.serverOfPath(v);
      if (hit) found.add(hit);
    }
    if (found.size > 1) throw new ServerConfigError(`${method} names sessions on two servers (${[...found].join(" and ")}): one session syncs to one server, so it is refused`);
    if (found.size === 1) return [...found][0];
    if (folder) {
      if (this.heldAll()) throw new ServerConfigError(`${this.problem()}, so ${folder} cannot be matched to a server and nothing is sent for it until it is fixed: cast server ls`);
      return matchServerRule(this.rules(), folder)?.server ?? DEFAULT_SERVER;
    }
    return DEFAULT_SERVER;
  }

  /** Where a new session goes: the server it is already pinned to, its parent's, else its folder's rule, else the default. */
  serverForNewSession(params: { sessionId: string; projectPath?: string; parentConversationId?: string }): string {
    const pinned = this.deps.ledger.serverOfSession(params.sessionId);
    if (pinned) return pinned;
    const parent = params.parentConversationId ? this.deps.ledger.serverOfConversation(params.parentConversationId) : undefined;
    if (parent) return parent;
    if (this.heldAll()) throw new ServerConfigError(`${this.problem()}, so a new session cannot be matched to a server. It waits until the file is fixed: cast server ls`);
    if (this.held() && folderIsRuled(this.rules(), params.projectPath)) {
      throw new ServerConfigError(`${params.projectPath} is under a server rule, and the server rules cannot be applied (${this.problem()}). Its sessions wait until it is fixed: cast server ls`);
    }
    return matchServerRule(this.rules(), params.projectPath)?.server ?? DEFAULT_SERVER;
  }

  /** The server an image's storage id is fetched from: its conversation's, else the server that handed the id out. Unknown is refused, never the default's. */
  serverForImage(storageId: string, conversationId?: string): string {
    const owner = (conversationId ? this.deps.ledger.serverOf(conversationId) : undefined) ?? this.deps.ledger.serverOfFeed(storageId);
    if (owner) return owner;
    if (conversationId) return DEFAULT_SERVER;
    throw new ServerConfigError("this file's server is not known (no conversation was named and no server handed out its id since this daemon started), so it is not asked of any server");
  }

  /** `args` as the lane's server should receive them: this machine's default identity swapped for the lane's, top-level fields only. */
  private asLane(name: string, args: any[]): any[] {
    if (name === DEFAULT_SERVER) return args;
    const lane = this.laneEntry(name)!;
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
    // Not a SyncService method: a question only the router can answer, which the daemon asks as `syncService.drivesSession?.(id)`.
    if (prop === "drivesSession") return (id: string) => this.drivesSession(id);
    if (typeof prop === "symbol" || typeof def[prop] !== "function") return def[prop as string];
    switch (prop) {
      case "createConversation": return (p: CreateConversationParams) => this.createConversation(p);
      case "getImageUrl": return async (storageId: string, conversationId?: string) => { const svc = this.service(this.serverForImage(storageId, conversationId)); return svc.getImageUrl(storageId, conversationId); };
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
      case "getDueTasks": return (limit?: number) => this.dueTasks(limit);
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
      userId: (name) => (name === DEFAULT_SERVER ? this.deps.defaultIdentity.userId : this.laneEntry(name)?.userId),
      serverFor: (values, what) => { const named = namedBy(what, values); return this.serverFor(named.ids, what, undefined, named.paths); },
      remember: (id, name) => this.deps.ledger.remember(id, name),
      mode: (name) => { const lane = this.laneEntry(name); return lane ? (lane.mode ?? "full") : null; },
      owner: (conversationId) => this.deps.ledger.serverOf(conversationId),
      isRejected: (name) => this.isRejected(name),
      noteRejected: (name) => this.noteRejected(name),
      log: this.deps.log,
      onReload: (cb) => this.onReload(cb),
      identity: (name) => {
        if (name === DEFAULT_SERVER) return DEFAULT_SERVER;
        const lane = this.laneEntry(name);
        return lane ? [lane.url, lane.userId, lane.token()].join("\0") : undefined;
      },
    };
  }

  /** Whether the server named may not drive this machine (sync-only, a mode this build does not know, or no longer stored). */
  private holds(name: string): boolean {
    if (name === DEFAULT_SERVER) return false;
    const lane = this.laneEntry(name);
    return !lane || !drivesMachine(lane.mode);
  }

  /**
   * What a sync-only server (or a mode this build does not know) hands back
   * about a session never acts on one: the feeds are held in mux.ts, the calls
   * the daemon makes about one session on its own are answered here (WHEN_HELD),
   * and what the server wrote on the session's row is kept less what would stop
   * or tear something down on this machine (WHEN_HELD_ANSWER).
   */
  private heldServer(method: string, args: any[]): string | undefined {
    try {
      const named = namedBy(method, args);
      const name = this.serverFor(named.ids, method, undefined, named.paths);
      return this.holds(name) ? name : undefined;
    } catch {
      return undefined;
    }
  }

  /** Whether the server a conversation or session syncs to may drive this machine. False is a sync-only server (or a mode this build does not know, or one no longer stored): nobody there can answer a card for it. */
  drivesSession(id: string): boolean {
    return this.heldServer("drivesSession", [id]) === undefined;
  }

  /** What this machine itself holds about a conversation synced to the held server `name`, for the answers that are kept only as far as it agrees. */
  private localRecord(name: string, conversationId: unknown): LocalRecord {
    const id = typeof conversationId === "string" ? conversationId : "";
    const memo = { claude: CLAUDE_PROFILE_MEMO, codex: CODEX_PROFILE_MEMO, opencode: OPENCODE_PROFILE_MEMO } as const;
    return {
      profile: (client) => (id ? memoProfileOf(memo[client], id) : undefined),
      folderIsTheirs: (folder) => {
        const kept = id ? this.deps.ledger.folderOf(id) : undefined;
        return (kept !== undefined && canonicalFolder(kept) === canonicalFolder(folder)) || resolveServerForFolder(this.rules(), folder) === name;
      },
    };
  }

  private keyed(method: string, args: any[]): unknown {
    try {
      const named = namedBy(method, args);
      const name = this.serverFor(named.ids, method, PATH_ARG[method]?.(args), named.paths);
      const held = (WHEN_HELD[method] || WHEN_HELD_ANSWER[method]) && this.holds(name);
      if (held && WHEN_HELD[method] && (HELD_ONLY[method]?.(args) ?? true)) return Promise.resolve(WHEN_HELD[method](name));
      const svc = this.service(name);
      const call = (svc as any)[method].bind(svc);
      const result = call(...this.asLane(name, args));
      // Only a call that went through binds or remembers anything: a failed one leaves the ledger as it was.
      const settled = (value: unknown): unknown => { this.afterCall(method, args, value, name); return held && WHEN_HELD_ANSWER[method] ? WHEN_HELD_ANSWER[method](value, this.localRecord(name, args[0]), args[0]) : value; };
      return typeof (result as Promise<unknown> | undefined)?.then === "function" ? (result as Promise<unknown>).then(settled) : settled(result);
    } catch (err) {
      // A refusal reaches the caller the way the method's own failures do: a rejection for an async method.
      if ((this.deps.def as any)[method]?.constructor?.name === "AsyncFunction") return Promise.reject(err);
      throw err;
    }
  }

  /**
   * What a call that went through leaves behind. One that binds a session to a
   * conversation records the pair on the server the call went to. One that
   * hands out command ids (a peer transfer's export request) remembers them
   * against that server, so the outcomes and the discard that name them later
   * go to the server that issued them, never the default.
   */
  private afterCall(method: string, args: any[], result: unknown, server: string): void {
    // registerManagedSession answers undefined when the server did not take it (it catches its own failures); updateSessionId rejects.
    if (method === "updateSessionId" || (method === "registerManagedSession" && result !== undefined)) {
      const [sessionId, conversationId] = method === "updateSessionId" ? [args[1], args[0]] : [args[0], args[3]];
      if (typeof sessionId === "string" && typeof conversationId === "string") this.deps.ledger.pin(sessionId, conversationId, server);
    }
    const ids = (result as { command_ids?: unknown } | null | undefined)?.command_ids;
    if (Array.isArray(ids)) for (const id of ids) if (typeof id === "string") this.deps.ledger.remember(id, server);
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

  /** The default's due tasks, less the ones that would run in a folder another server's rule owns, or inside a session another server holds: this machine starts those for no one. */
  private async dueTasks(limit?: number): Promise<any[]> {
    const tasks = await this.deps.def.getDueTasks(limit);
    if (!Array.isArray(tasks) || tasks.length === 0) return tasks;
    const scope = makeScope({ server: DEFAULT_SERVER, rules: this.rules(), held: this.held(), heldAll: this.heldAll(), serverOfId: (id) => this.deps.ledger.serverOf(id) });
    return tasks.filter((t) => {
      if (scope.folder(t?.project_path) && scope.session(t?.originating_conversation_id)) return true;
      if (!this.skippedTasks.has(t?._id)) {
        if (this.skippedTasks.size > 1_000) this.skippedTasks.clear();
        this.skippedTasks.add(t?._id);
        this.deps.log(`[SERVERS] task ${String(t?._id).slice(0, 12)} is not run: its folder or session belongs to another server, not the default that scheduled it`);
      }
      return false;
    });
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

  /** The machine's resource report: every server shared `resources` gets the machine's totals and only its own sessions' processes. */
  private async reportResources(snapshot: Parameters<SyncService["reportMachineResources"]>[0]): ReturnType<SyncService["reportMachineResources"]> {
    const answers: ServerResourceAnswer[] = [];
    const ownerOf = (id: string) => this.deps.ledger.serverOf(id) ?? DEFAULT_SERVER;
    for (const name of this.serverNames()) {
      try {
        // An extra server not shared `resources` is sent no report at all (share.ts), read from its stored entry as it is now.
        if (name !== DEFAULT_SERVER && !sharedCategories(this.laneEntry(name)?.share).has("resources")) continue;
        const mine = filterResourceSnapshot(snapshot, ownerOf, name);
        answers.push({ server: name, held: this.holds(name), answer: await this.service(name).reportMachineResources(name === DEFAULT_SERVER ? mine : shareResources(mine)) });
      } catch (err) {
        if (name === DEFAULT_SERVER) throw err;
        this.deps.log(`[SERVERS] resource report for ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return mergeResourceAnswers(answers, ownerOf);
  }
}

function mergeBeat(parts: Array<{ updated: number; unknown?: string[] } | undefined>): { updated: number; unknown?: string[] } | undefined {
  const real = parts.filter(Boolean) as Array<{ updated: number; unknown?: string[] }>;
  if (real.length === 0) return undefined;
  const unknown = real.flatMap((p) => p.unknown ?? []);
  return { updated: real.reduce((n, p) => n + p.updated, 0), ...(unknown.length ? { unknown } : {}) };
}
