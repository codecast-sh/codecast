// `cast notify`: how loudly the person hears one session (convex
// sessionWatch). The same four levels as the session menu's Notifications
// submenu on the web and the phone.

export type NotifyLevel = "default" | "all" | "needs_input" | "muted";

const WORDS: Record<string, NotifyLevel> = {
  all: "all",
  every: "all",
  "needs-input": "needs_input",
  needs_input: "needs_input",
  input: "needs_input",
  mute: "muted",
  muted: "muted",
  default: "default",
  unmute: "default",
  off: "default",
};

export const NOTIFY_LEVEL_LABEL: Record<NotifyLevel, string> = {
  default: "default (the usual rules and your mutes)",
  all: "every message",
  needs_input: "every time it needs input",
  muted: "muted",
};

/** The level a typed word names, or null for a word that names none. */
export function parseNotifyLevel(word: string): NotifyLevel | null {
  return WORDS[word.trim().toLowerCase()] ?? null;
}

export type NotifyRow = { conversation_id: string; level: Exclude<NotifyLevel, "default">; updated_at: number };

/** One line per session setting, newest first. */
export function formatNotifyList(rows: NotifyRow[], titleOf: (id: string) => string): string[] {
  if (rows.length === 0) return ["No session has its own notification setting: every one follows the default."];
  return [...rows]
    .sort((a, b) => b.updated_at - a.updated_at)
    .map((r) => `${r.conversation_id.slice(0, 7)}  ${NOTIFY_LEVEL_LABEL[r.level].padEnd(26)}  ${titleOf(r.conversation_id)}`.trimEnd());
}

// `cast notify focus`: "only my top priorities" (convex priorityFocus). The
// person's top N in each workspace ring, plus the priorities they said ring,
// minus the ones they said hold; sessions with no priority of theirs follow
// the unfiled switch. Anything held lands in the bell without a buzz.

export type FocusRow = { _id: string; short_id: string; title: string; workspace: string; workspace_name?: string; rank: number; rings: boolean; override: "always" | "never" | null };
export type FocusState = { focus: { on: boolean; top: number; unfiled?: boolean }; priorities: FocusRow[] };

/** The setting and each list, one line per priority: ● rings, ○ held, with the override that made it so. */
export function formatFocus(state: FocusState): string[] {
  const f = state.focus;
  if (!f.on) return ["Only my top priorities: off. Every session can buzz you.", "Turn it on: cast notify focus on --top 3"];
  const lines = [`Only my top priorities: on, top ${f.top} of each list. Sessions with no priority of yours: ${f.unfiled ? "ring" : "held"}.`];
  const byWs = new Map<string, FocusRow[]>();
  for (const p of state.priorities) byWs.set(p.workspace, [...(byWs.get(p.workspace) ?? []), p]);
  for (const [ws, rows] of byWs) {
    lines.push("", rows[0]?.workspace_name ?? ws);
    for (const p of rows) {
      const mark = p.rings ? "●" : "○";
      const why = p.override === "always" ? "  (always rings)" : p.override === "never" ? "  (held by you)" : "";
      lines.push(`  ${mark} ${String(p.rank).padStart(2)}  ${p.short_id.padEnd(8)} ${p.title}${why}`);
    }
  }
  return lines;
}

const FOCUS_REASON: Record<string, string> = {
  off: "rings: focus is off",
  not_yours: "rings: it is someone else's session reaching you",
  session_setting: "rings: you set this session to notify you",
  in_set: "rings: it serves a priority in your focus",
  out_of_set: "held: it serves a priority outside your focus",
  unfiled_rings: "rings: it serves no priority of yours, and those ring",
  unfiled_held: "held: it serves no priority of yours",
};

/** One line saying why a session rings or is held. */
export function formatFocusWhy(r: { reason: string; title: string; priority: { short_id: string; rank: number | null; title: string } | null }): string {
  const p = r.priority ? ` (${r.priority.short_id}${r.priority.rank != null ? `, #${r.priority.rank}` : ", not active"}: ${r.priority.title})` : "";
  return `${r.title}: ${FOCUS_REASON[r.reason] ?? r.reason}${p}`;
}
