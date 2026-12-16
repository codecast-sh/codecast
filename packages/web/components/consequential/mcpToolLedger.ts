// The review before a shared MCP tool is turned on (settings > Shared MCP
// servers). The tool is the server's, and what it says about itself is the
// server's word, so the review names the tool and the server host and shows
// the server's description whole beside the review (the page passes it as the
// review's body: it is the server's text, not ours, and never a row), and the
// server's read only claim as a claim. Turning it off stays one press. The
// review also holds the tool's input schema (the page opens it on demand), and
// the switch carries the hash of what it showed (settings > Shared MCP servers).
import type { SwitchLedger } from "./ConsequentialSwitch";

export function mcpToolLedger(t: { tool: string; host: string; readOnlyHint?: boolean; wasChanged?: boolean; blocked?: string }): SwitchLedger {
  return {
    name: "Shared MCP tool",
    subject: `${t.tool} · ${t.host}`,
    figures: [],
    rows: [
      { k: "Tool", v: t.tool },
      { k: "Server", v: t.host },
      t.readOnlyHint === true ? { k: "Server says", v: "Read only" } : { k: "Server says", v: "Nothing about it" },
      ...(t.wasChanged ? [{ k: "Before", v: "Server changed it", tone: "warn" as const }] : []),
      // A refresh is what notices a change, so that is what the row says.
      { k: "If changed", v: "Off at next refresh" },
    ],
    stop: "Switch off here",
    confirm: "Turn on",
    ...(t.blocked ? { blocked: t.blocked } : {}),
  };
}

/** The review before a shared MCP server is removed: its tools, and its key with it. The server's name is typed, since a key cannot be taken back. */
export function mcpRemoveLedger(s: { name: string; host: string; hasKey: boolean; toolsOn: number; blocked?: string }): SwitchLedger {
  return {
    name: "Remove MCP server",
    subject: `${s.name} · ${s.host}`,
    shift: null,
    figures: [{ value: String(s.toolsOn), label: "tools on" }],
    rows: [
      { k: "Server", v: s.name },
      { k: "Tools", v: "Removed with it" },
      { k: "Key", v: s.hasKey ? "Deleted with it" : "None held", tone: s.hasKey ? "warn" : undefined },
    ],
    stop: "Add it again",
    confirm: "Remove",
    typed: { k: "Server name", expect: s.name },
    ...(s.blocked ? { blocked: s.blocked } : {}),
  };
}
