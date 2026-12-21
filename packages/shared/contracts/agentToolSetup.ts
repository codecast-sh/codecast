/**
 * The one-time setup an agent tool needs on the human's machine, surfaced in
 * the conversation where the agent got blocked.
 *
 * `cast browser` needs the Chrome extension installed and paired; `cast
 * computer` needs two macOS grants for its helper. An agent cannot do either:
 * both are a person clicking in Chrome or System Settings. So when a command
 * fails for that reason, it prints one marker line naming the tool, and the
 * transcript renders a setup card under the command. The card asks the
 * session's machine where setup stands and starts each step there through the
 * `agent_tool_setup` daemon command.
 *
 * PURE isomorphic data: the CLI, Convex and the web all import it.
 */

export const AGENT_SETUP_TOOLS = ["browser", "computer"] as const;
export type AgentSetupTool = (typeof AGENT_SETUP_TOOLS)[number];

/** What the setup card's Continue button sends the blocked session once its
 *  setup is done. A press, not something the person typed. */
export const AGENT_SETUP_CONTINUE_MESSAGE: Record<AgentSetupTool, string> = {
  browser: "The Chrome extension is connected now. Retry the browser command and continue.",
  computer: "cast computer's Accessibility and Screen Recording permissions are granted now. Retry and continue.",
};

/**
 * The page that explains a tool and walks a person through its setup, live
 * for one machine when `?device=` names it. Every place that hands a person
 * this setup (the CLI, the extension's first run, agent guidance, the feature
 * pages) sends them here.
 */
export function agentSetupPagePath(tool: AgentSetupTool): string {
  return `/setup/${tool}`;
}

export const AGENT_SETUP_PAGE_ORIGIN = "https://codecast.sh";

/** The page's public URL, for text that leaves the app (agent guidance, the extension). */
export function agentSetupPageUrl(tool: AgentSetupTool, origin = AGENT_SETUP_PAGE_ORIGIN, deviceId?: string): string {
  return `${origin.replace(/\/$/, "")}${agentSetupPagePath(tool)}${deviceId ? `?device=${encodeURIComponent(deviceId)}` : ""}`;
}

export function isAgentSetupTool(value: unknown): value is AgentSetupTool {
  return typeof value === "string" && (AGENT_SETUP_TOOLS as readonly string[]).includes(value);
}

// Same shape as the inline-image marker (cli/src/inlineImage.ts): invisible
// separators around a readable name, on a line of its own.
const MARKER_OPEN = "⁢cast:setup ";
const MARKER_CLOSE = "⁢";
// Leading whitespace is allowed: a batch indents each step's output under it.
const MARKER_LINE = /^[ \t]*\u2062cast:setup (\w+)\u2062[ \t]*$/gm;

/** The line a failed command prints so the transcript shows the setup card. */
export function agentSetupMarker(tool: AgentSetupTool): string {
  return `${MARKER_OPEN}${tool}${MARKER_CLOSE}`;
}

/** What a command tells the agent beside the marker. */
export const AGENT_SETUP_AGENT_LINE =
  "In a codecast session the human now sees a setup card under this command: ask them to finish it there, then retry.";

/** What a command prints after its own failure text: the agent's next step, then the marker line. */
export function agentSetupLines(tool: AgentSetupTool): string[] {
  return [AGENT_SETUP_AGENT_LINE, agentSetupMarker(tool)];
}

/** Cheap test for a marker, for a feed that only needs to know a row carries the card. */
export function hasAgentSetupMarker(text: string | undefined | null): boolean {
  return !!text && text.includes(MARKER_OPEN);
}

/** The tool a command output asks setup for, and the output without the marker. */
export function extractAgentSetup(text: string): { tool: AgentSetupTool | null; text: string } {
  if (!text || !text.includes(MARKER_OPEN)) return { tool: null, text };
  let tool: AgentSetupTool | null = null;
  const cleaned = text.replace(MARKER_LINE, (_m, name: string) => {
    if (isAgentSetupTool(name)) tool = name;
    return "";
  });
  return { tool, text: cleaned.replace(/\n{3,}/g, "\n\n").trimEnd() };
}

/** `agent_tool_setup` args. check reads where setup stands; start runs the next step on that machine. */
export interface AgentToolSetupArgs {
  tool: AgentSetupTool;
  op: "check" | "start";
}

/**
 * The machine's answer. `ready` is the one bit the card turns on; the rest
 * says which step is left. `detail` carries a reason the card shows verbatim
 * (an unsupported platform, a helper that could not be read).
 */
export type AgentToolSetupStatus =
  | {
      tool: "browser";
      ready: boolean;
      /** The extension is installed in some Chrome profile on the machine.
       *  Absent from daemons that predate the field, and where Chrome's
       *  profiles cannot be read. */
      installed?: boolean;
      /** The bridge holds a token the extension was handed at least once. */
      paired: boolean;
      /** The extension is connected to this machine's bridge host now. */
      connected: boolean;
      chrome_running: boolean;
      detail?: string;
    }
  | {
      tool: "computer";
      ready: boolean;
      accessibility: boolean;
      screen_recording: boolean;
      /** False off macOS/Linux or when the helper cannot be read. */
      supported: boolean;
      /** The helper's Messages grants, present only on a Mac where Messages
       *  is on (`cast imsg enable`). They never gate `ready`: cast computer
       *  works without them. */
      messages?: {
        full_disk_access: MessagesGrantState;
        automation: MessagesGrantState;
        /** imsg is fetched once, when Messages turns on; `needed` until it is on this Mac. Absent from older CLIs. */
        download?: "ready" | "needed";
      };
      detail?: string;
    };

/** One Messages grant as the helper's own imsg service reads it. `ask`: never asked; `unknown`: the service did not answer. */
export type MessagesGrantState = "granted" | "off" | "ask" | "unknown";

/**
 * The setup a session's agent hit and only a person can do: the tool whose
 * marker a command printed, and when. Stamped on the conversation at message
 * ingest (conversations.tool_blocker) so the inbox can file every session
 * stuck on the same machine's setup under one card, from a fact the machine
 * printed rather than the agents' own wording.
 */
export type ToolBlocker = { tool: AgentSetupTool; at: number };

type BlockerRow = { timestamp?: number; tool_results?: ReadonlyArray<{ content?: unknown }> | null };

/** The newest blocker a batch of rows reports, when it is newer than the one on the row. */
export function nextToolBlocker(rows: ReadonlyArray<BlockerRow>, current: ToolBlocker | null | undefined): ToolBlocker | null {
  let found: ToolBlocker | null = null;
  for (const row of rows) {
    for (const result of row.tool_results ?? []) {
      if (typeof result.content !== "string" || !hasAgentSetupMarker(result.content)) continue;
      const { tool } = extractAgentSetup(result.content);
      const at = row.timestamp ?? 0;
      if (tool && (!found || at >= found.at)) found = { tool, at };
    }
  }
  if (!found || (current && current.at >= found.at)) return null;
  return found;
}

/**
 * The setup a session still waits on: its blocker, until the next turn opens,
 * whoever opens it (conversations.last_turn_at: a person, the Continue press,
 * a lead's message, a trigger or a wake). A retry that works inside the same
 * turn leaves it set, but that turn then ends on the agent's own word, and only
 * a turn that ends in Needs You is ever grouped.
 */
export function openToolBlocker(row: { tool_blocker?: { tool: string; at: number } | null; last_turn_at?: number | null }): AgentSetupTool | null {
  const b = row.tool_blocker;
  if (!b || !isAgentSetupTool(b.tool)) return null;
  return b.at > (row.last_turn_at ?? 0) ? b.tool : null;
}

/** A row that can carry the stamp (the inbox row type takes it from here). */
export type ToolBlockerRow = { tool_blocker?: { tool: string; at: number } | null };

/** Several Needs You sessions open on the same setup of the same machine: one card, one fix. */
export type SharedBlockerGroup<T> = { key: string; tool: AgentSetupTool; deviceId: string | null; since: number; sessions: T[] };

type GroupableRow = ToolBlockerRow & { _id: string; owner_device_id?: string | null };

/**
 * Files the sessions waiting on the same machine's setup (an open
 * tool_blocker with the same tool and machine) into one group each, when at
 * least `min` share it; everything else stays a row of its own, in order.
 * Groups come in the order of their first session.
 */
export function groupSharedBlockers<T extends GroupableRow>(rows: readonly T[], min = 2): { groups: SharedBlockerGroup<T>[]; rest: T[] } {
  const byKey = new Map<string, SharedBlockerGroup<T>>();
  for (const row of rows) {
    const b = row.tool_blocker;
    if (!b || !isAgentSetupTool(b.tool)) continue;
    const deviceId = row.owner_device_id ?? null;
    const key = `${b.tool}:${deviceId ?? ""}`;
    const group = byKey.get(key) ?? { key, tool: b.tool, deviceId, since: b.at, sessions: [] };
    group.sessions.push(row);
    group.since = Math.min(group.since, b.at);
    byKey.set(key, group);
  }
  const groups = [...byKey.values()].filter((g) => g.sessions.length >= min);
  const grouped = new Set(groups.flatMap((g) => g.sessions.map((s) => s._id)));
  return { groups, rest: rows.filter((row) => !grouped.has(row._id)) };
}

/** The card's headline: the blocker as a person names it. */
export const SHARED_BLOCKER_TITLE: Record<AgentSetupTool, string> = {
  browser: "Chrome extension not connected",
  computer: "Mac app permissions missing",
};

/** The blocker's part of the inbox wake signature: written on a failed command and over once the next turn opens, never on heartbeats. */
export function toolBlockerSig(row: ToolBlockerRow): string {
  return row.tool_blocker ? `${row.tool_blocker.tool}:${row.tool_blocker.at}` : "";
}
