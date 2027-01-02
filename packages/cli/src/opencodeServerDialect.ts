// The two HTTP dialects of `opencode serve`, behind one small interface.
//
// OpenCode 1.x serves its API at the root (`/global/health`, `/session`, `/event`) and reports
// events as `{type, properties}`. OpenCode 2.x serves everything under `/api/...`, wraps every
// answer in `{data}`, reports events as `{type, data}`, and answers `/global/health` with its web
// page. The caller (opencodeServer.ts) never branches: it asks the server which dialect it speaks
// once per started server (`probeOpencodeDialect`) and calls the methods of the one it got. Loaded by dynamic
// import when a server starts, so it stays off the daemon's boot graph.
//
// Source for the 2.x side (read, never run): opencode v2.5.1 and v2.6.6, `packages/protocol/openapi.json`
// (routes and bodies), `packages/server/src/{process,location,auth}.ts` (readiness, directory header,
// password), `packages/core/src/session/{projector,synthetic}.ts` (fork cut, inbox), and
// `packages/schema/src/session-event.ts` (events).

import { mapOpencodeEvent } from "./opencodeServer.js";
import type { OpencodeApiSession, OpencodeRawEvent, OpencodeServerEvent, OpencodeWorkState } from "./opencodeServer.js";

/** Something this OpenCode cannot do (or answered in a way we do not understand). The message names the version. */
export class OpencodeUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpencodeUnsupportedError";
  }
}

/** One authenticated request to the running server. `headers` are added to the launch's own. */
export type OpencodeCall = <T>(method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;

export interface OpencodeDialect {
  readonly name: "v1" | "v2";
  /** The SSE route. */
  readonly eventPath: string;
  mapEvent(raw: OpencodeRawEvent): OpencodeServerEvent | null;
  createSession(call: OpencodeCall, body: { title?: string; parentID?: string }, directory?: string): Promise<OpencodeApiSession>;
  /** `messageID` is the first message the fork must NOT hold: the fork keeps everything strictly before it. Omitted: the whole history. */
  fork(call: OpencodeCall, sessionId: string, opts: { messageID?: string; directory?: string }): Promise<OpencodeApiSession>;
  listSessions(call: OpencodeCall): Promise<OpencodeApiSession[]>;
  /** Puts `text` in the session's history for the next turn to read, without starting a model turn. Returns the stored item's id. */
  seedHistory(call: OpencodeCall, sessionId: string, text: string, directory?: string): Promise<{ info: { id: string } }>;
}

const directoryQuery = (directory?: string): string => (directory ? `?directory=${encodeURIComponent(directory)}` : "");

function propSessionId(props: Record<string, unknown> | undefined): string | undefined {
  const sid = props?.sessionID;
  return typeof sid === "string" ? sid : undefined;
}

// ── 1.x ──────────────────────────────────────────────────────────────────────

export const OPENCODE_V1: OpencodeDialect = {
  name: "v1",
  eventPath: "/event",
  mapEvent: mapOpencodeEvent,
  createSession: (call, body, directory) => call<OpencodeApiSession>("POST", `/session${directoryQuery(directory)}`, body),
  // 1.x's `messageID` cuts strictly before that message (see conversations.ts, forkFromMessage).
  fork: (call, sessionId, opts) =>
    call<OpencodeApiSession>("POST", `/session/${sessionId}/fork${directoryQuery(opts.directory)}`, opts.messageID ? { messageID: opts.messageID } : {}),
  listSessions: (call) => call<OpencodeApiSession[]>("GET", "/session"),
  // opencode 1.x exposes no history import, but a session's model context is its messages, so a rebuilt
  // conversation lands as one `noReply` user message the next turn reads (it starts no model turn).
  seedHistory: (call, sessionId, text, directory) =>
    call<{ info: { id: string } }>("POST", `/session/${sessionId}/message${directoryQuery(directory)}`, { noReply: true, parts: [{ type: "text", text }] }),
};

// ── 2.x ──────────────────────────────────────────────────────────────────────

/**
 * Map a 2.x event. The TUI's own client derives a session's state from the execution events (the
 * `session.status` and `session.idle` events are declared in the schema, but nothing in the server
 * publishes them), so those are what turns working and idle here:
 *
 *   session.execution.started                         → working
 *   session.execution.succeeded | failed | interrupted → idle  (a failed turn is idle, as 1.x's session.error is)
 *   permission.asked / permission.replied              → permission_blocked / working
 *   session.status / session.idle                      → as 1.x, should a build publish them
 *   session.retry.scheduled, content events, anything unknown → no workState
 */
export function mapOpencodeEventV2(raw: OpencodeRawEvent): OpencodeServerEvent | null {
  if (!raw || typeof raw.type !== "string") return null;
  const sessionId = propSessionId(raw.data);
  let workState: OpencodeWorkState | undefined;
  switch (raw.type) {
    case "session.execution.started":
      workState = "working";
      break;
    case "session.execution.succeeded":
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.idle":
      workState = "idle";
      break;
    case "session.status": {
      const status = raw.data?.status as { type?: string } | undefined;
      workState = status?.type === "idle" ? "idle" : status?.type === "busy" || status?.type === "retry" ? "working" : undefined;
      break;
    }
    case "permission.asked":
      workState = "permission_blocked";
      break;
    case "permission.replied":
      workState = "working";
      break;
    default:
      workState = undefined;
  }
  return { type: raw.type, sessionId, workState, raw };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A 2.x session info: `{id, title, location: {directory}, projectID, parentID}`. */
function sessionOf(info: unknown, what: string): OpencodeApiSession {
  if (!isRecord(info) || typeof info.id !== "string") throw new OpencodeUnsupportedError(`OpenCode 2.x answered ${what} without a session id`);
  const location = isRecord(info.location) ? info.location : undefined;
  return {
    id: info.id,
    ...(typeof info.title === "string" ? { title: info.title } : {}),
    ...(typeof location?.directory === "string" ? { directory: location.directory } : {}),
    ...(typeof info.projectID === "string" ? { projectID: info.projectID } : {}),
    ...(typeof info.parentID === "string" ? { parentID: info.parentID } : {}),
  };
}

const unwrap = (answer: unknown, what: string): unknown => {
  if (!isRecord(answer) || !("data" in answer)) throw new OpencodeUnsupportedError(`OpenCode 2.x answered ${what} in a shape codecast does not know`);
  return answer.data;
};

/** Handed to the TUI as the label of the seeded message, so a person sees what it is without reading the history. */
const SEED_LABEL = "Conversation history imported from codecast";

export const OPENCODE_V2: OpencodeDialect = {
  name: "v2",
  eventPath: "/api/event",
  mapEvent: mapOpencodeEventV2,
  async createSession(call, body, directory) {
    // 2.x ignores `?directory=`. The body's location is where the session lives (a child session takes its parent's),
    // so no `x-opencode-directory` header is sent: the create route does not read it (protocol/src/groups/session.ts).
    const payload = { ...body, ...(directory && !body.parentID ? { location: { directory } } : {}) };
    return sessionOf(unwrap(await call<unknown>("POST", "/api/session", payload), "a session create"), "a session create");
  },
  async fork(call, sessionId, opts) {
    // A fork lives where its parent lives: 2.x has no directory on the fork route.
    if (opts.directory) throw new OpencodeUnsupportedError("OpenCode 2.x cannot fork a session into another directory");
    const answer = unwrap(
      await call<unknown>("POST", `/api/session/${encodeURIComponent(sessionId)}/fork`, opts.messageID ? { before: opts.messageID } : {}).catch((err) => {
        // codecast's id for a message can be one OpenCode 2.x no longer holds (a compaction summary, a failed-turn banner).
        // Say so, instead of leaving a bare 404 in the log: nothing was forked, and the caller falls back to rebuilding.
        if (opts.messageID && (err as { status?: number }).status === 404) {
          throw new OpencodeUnsupportedError(`OpenCode 2.x does not know message ${opts.messageID} in session ${sessionId} (it answered 404), so it could not fork before it and no fork was made`);
        }
        throw err;
      }),
      "a fork",
    );
    const forked = sessionOf(answer, "a fork");
    // The fork's own record says where it was cut. A fork that cut somewhere else than asked is never handed back as the person's fork.
    const fork = isRecord(answer) && isRecord(answer.fork) ? answer.fork : undefined;
    const boundary = isRecord(fork?.boundary) ? fork.boundary : undefined;
    const cutAsked = opts.messageID ? boundary?.type === "before" && boundary.messageID === opts.messageID : boundary?.type === "through";
    if (fork?.sessionID !== sessionId || !cutAsked) throw new OpencodeUnsupportedError("OpenCode 2.x forked the session somewhere other than the message asked for, so the fork was not used");
    return { ...forked, parentID: sessionId };
  },
  async listSessions(call) {
    const list = unwrap(await call<unknown>("GET", "/api/session"), "a session list");
    return Array.isArray(list) ? list.map((info) => sessionOf(info, "a session list")) : [];
  },
  // `synthetic` with `resume: false` only queues the text in the session's inbox: the server rings no doorbell and
  // starts no turn (core/src/session/synthetic.ts), so nothing is spent until the person's own next message, which
  // takes it along. The reader skips `synthetic` messages, so the history never syncs back to codecast. The route finds the
  // session by id, so it takes no directory.
  async seedHistory(call, sessionId, text) {
    const answer = unwrap(
      await call<unknown>("POST", `/api/session/${encodeURIComponent(sessionId)}/synthetic`, { text, description: SEED_LABEL, resume: false }),
      "a history import",
    );
    if (!isRecord(answer) || typeof answer.id !== "string") throw new OpencodeUnsupportedError("OpenCode 2.x answered a history import without an item id");
    return { info: { id: answer.id } };
  },
};

// ── Asking the server which one it speaks ────────────────────────────────────

export type DialectProbe = { kind: "ready"; dialect: OpencodeDialect } | { kind: "wait"; why: string };

async function probeRoute(fetchFn: typeof fetch, url: string, headers: Record<string, string>): Promise<{ status: number | "unreachable"; body?: unknown }> {
  try {
    const resp = await fetchFn(url, { headers, signal: AbortSignal.timeout(2000) });
    if (!resp.ok) return { status: resp.status };
    // Answered 200 but not with JSON (2.x serves its web page on any unknown path): a body, not an answer.
    return { status: resp.status, body: await resp.json().catch(() => undefined) };
  } catch {
    return { status: "unreachable" };
  }
}

/**
 * One look at a started server: 1.x answers `GET /global/health` with `{healthy: true}`, 2.x answers
 * `GET /api/info` with its identity (and 503 while it boots). The dialect is decided by which route
 * answers, never by a version string. Nothing answering is `wait`, with what each route said.
 */
export async function probeOpencodeDialect(fetchFn: typeof fetch, baseUrl: string, headers: Record<string, string>): Promise<DialectProbe> {
  const v1 = await probeRoute(fetchFn, `${baseUrl}/global/health`, headers);
  if (isRecord(v1.body) && v1.body.healthy === true) return { kind: "ready", dialect: OPENCODE_V1 };
  const v2 = await probeRoute(fetchFn, `${baseUrl}/api/info`, headers);
  if (isRecord(v2.body) && typeof v2.body.pid === "number" && isRecord(v2.body.paths)) return { kind: "ready", dialect: OPENCODE_V2 };
  return { kind: "wait", why: `/global/health ${v1.status}, /api/info ${v2.status}` };
}

// ── Starting the serve child ─────────────────────────────────────────────────

/** `opencode --version` stdout, or null when it could not be run in time. */
export type ReadOpencodeVersion = (binary: string, env: NodeJS.ProcessEnv) => Promise<string | null>;

export const readOpencodeVersion: ReadOpencodeVersion = async (binary, env) => {
  const { execFileAsync, whichBin } = await import("./proc.js");
  try {
    const bin = whichBin(binary, env.PATH) ?? binary;
    return (await execFileAsync(bin, ["--version"], { env, encoding: "utf8", timeout: 5_000 })).stdout;
  } catch {
    return null;
  }
};

/**
 * The OPENCODE_CONFIG_CONTENT a serve child starts with. Any 2.x server process runs the automation scheduler, and
 * the sidecar stops itself after a minute idle, so a due automation could start a paid turn and be cut. With
 * `automations: false` the process takes no part: v2.6.6 never takes the scheduler lease for it (core/src/automation.ts
 * `hasEnabledRows`), v2.5.1 takes it when no other process has it, runs nothing, and puts a slot that came due off by an hour.
 * The content loads after the person's own files (core/src/config.ts). 1.x is never sent the key, since it may refuse
 * a config it does not know, so the major version has to be known: it comes from `--version`, never from the server's
 * dialect, and when it cannot be read the child starts as before. What the person already has in the variable is kept:
 * merged when it is a JSON object, left exactly as it is (and never quoted) when it is anything else.
 */
export async function serveConfigContent(
  binary: string,
  env: NodeJS.ProcessEnv,
  readVersion: ReadOpencodeVersion = readOpencodeVersion,
): Promise<{ content?: string; note?: string }> {
  let major: number | null = null;
  try {
    const out = await readVersion(binary, env);
    if (out !== null) major = (await import("./opencodeProfileCli.js")).opencodeMajorVersion(out);
  } catch {}
  if (major === null) return { note: "could not read the OpenCode version, starting it without turning automations off" };
  if (major < 2) return {};
  const existing = env.OPENCODE_CONFIG_CONTENT;
  if (existing === undefined || existing.trim() === "") return { content: JSON.stringify({ automations: false }) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {}
  if (!isRecord(parsed)) return { content: existing, note: "OPENCODE_CONFIG_CONTENT is not a JSON object, so automations are not turned off for this server" };
  return { content: JSON.stringify({ ...parsed, automations: false }) };
}
