// The gateway for shared MCP servers (docs/architecture/shared-mcp-servers.md):
// what runs one tool call for a session, and what its log records. The numbers
// are here, in one place, so the backend, the CLI and the app agree on them.

/** The longest name a server may give a tool, and so the longest tool name a call may carry. */
export const MCP_MAX_TOOL_NAME_CHARS = 128;

/** The longest server name that can exist (serverNameProblem allows 40), and the most a call is read for. */
export const MCP_MAX_SERVER_NAME_CHARS = 40;

/** The most characters of a session id a call is read for. */
export const MCP_MAX_SESSION_REF_CHARS = 200;

/** A call's arguments, as the JSON text a client sends. A tool takes a handful of values, and the log never keeps them. */
export const MCP_MAX_ARGS_BYTES = 32 * 1024;

/**
 * What an agent receives from one call, in characters, after the server's text
 * is scrubbed. Bigger answers are cut and say so: an agent reads the answer
 * into its context, so the bound is about what it can use (roughly 12,000
 * tokens), well under the 2 MB the client will read from a server.
 */
export const MCP_MAX_RESULT_CHARS = 50_000;

/** One call, from the first request to the session's close. Longer than a refresh's per-request wait, because a tool may do work. */
export const MCP_CALL_DEADLINE_MS = 60_000;

/**
 * How many calls a session may make in a minute, a person across all their
 * sessions, and a workspace altogether. An agent working normally calls a tool
 * every few seconds, so 30 a minute leaves a busy session room and stops a loop.
 * A person's 60 holds two busy sessions and bounds the log, since every session a
 * person owns has a bucket of its own. The workspace's 120 is what the servers'
 * own per-key limits are sized for (most allow about 60 to 100 a minute per key),
 * so a team's sessions together cannot burn the key. The session and person
 * limits count every call of theirs, refused ones too, so a loop of refusals is
 * held. The workspace limit counts only calls that reached, or were about to
 * reach, the server (`started`, `ok`, `error`), so refused calls cannot lock a
 * team out. All are counted from the log itself over a rolling minute, so there
 * is no second counter to drift.
 */
export const MCP_CALLS_PER_SESSION_PER_MINUTE = 30;
export const MCP_CALLS_PER_PERSON_PER_MINUTE = 60;
export const MCP_CALLS_PER_WORKSPACE_PER_MINUTE = 120;
export const MCP_RATE_WINDOW_MS = 60_000;

/**
 * How long a call's record is kept. A record is the tool, who, when, how long,
 * how big and the outcome, never the arguments or the answer. Thirty days
 * covers a billing month and the time an admin takes to notice a surprise,
 * and is short enough that the log is not a second store of what people asked.
 */
export const MCP_CALL_RETENTION_DAYS = 30;

/** The most records a read returns. */
export const MCP_CALLS_PAGE = 50;

/**
 * `started` is a call that has not finished: the record is written before the
 * server is asked, so a call whose action dies still leaves its trace.
 * `denied` is refused before the server was asked (the tool is off or changed,
 * the arguments are no good, the key no longer opens), `error` is a call that was
 * made and failed, and `limited` is held back by the rate limit.
 */
export type McpCallStatus = "started" | "ok" | "error" | "denied" | "limited";

/** Who made the call: a person signed in to the app, or an api token (what `cast` and an agent hold). */
export type McpCallVia = "person" | "token";

/** One line of the log, as `cast mcp calls` and the settings page draw it. */
export type McpCallRow = {
  _id: string;
  tool: string;
  /** Display name of the person the call ran as. */
  person: string;
  via: McpCallVia;
  /** The session that made it (its short id), when one did. */
  session?: string;
  /**
   * The call named no session. The session is the client's word, so a call without one is
   * held to the person's membership alone and may reach any workspace they belong to.
   */
  no_session?: boolean;
  status: McpCallStatus;
  /** Why it was refused or failed: a sentence the backend wrote, never the server's body. */
  error?: string;
  ms: number;
  /** The size of what the server answered, before it was cut for the agent. */
  bytes: number;
  /** How many bytes of arguments were sent. */
  arg_bytes: number;
  /** Held back more than once within the same minute. */
  repeats?: number;
  at: number;
};

/** What a call hands back to the agent. */
export type McpCallResult = {
  /** The server's text answer, scrubbed and cut. */
  text: string;
  /** The tool said its own call failed: the text is its explanation. */
  is_error: boolean;
  /** The answer was longer than the agent receives. */
  truncated: boolean;
  bytes: number;
  ms: number;
};

/** One enabled tool as an agent reads it: the stored definition a person approved. */
export type McpToolDefinition = {
  name: string;
  description?: string;
  input_schema_json: string;
  read_only_hint?: boolean;
};
