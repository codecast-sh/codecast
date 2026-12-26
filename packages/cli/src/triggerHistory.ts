// What `cast trigger history` prints. The backend answers with the newest page
// of edits and `next_before` when older ones are left, because a trigger
// edited 500 times holds more history than one answer can carry.
import { c, fmt } from "./colors.js";

type Snapshot = Record<string, any>;
export interface HistoryPage {
  short_id?: string;
  title: string;
  current: Snapshot;
  conversation_short_ids?: Record<string, string>;
  /** Every edit the trigger has had; only on the newest page, and not from an older backend. */
  edit_count?: number;
  /** Ask with this as `before` for the page older than this one. */
  next_before?: number;
  /** Oldest first. */
  revisions?: Array<{ revision: number; actor_name: string; source: string; changed_fields: string[]; before: Snapshot; created_at: number }>;
}

/** One editable field, rendered for reading: durations as "4h", run_at as a date, the prompt as its first line. */
function showField(field: string, snap: Snapshot, sessions: Record<string, string>, formatMs: (ms: number) => string): string {
  const val = snap?.[field];
  // A cleared binding is not "nothing": it is what makes runs spawn
  // fresh, so the line has to say that rather than read as a blank.
  if (field === "originating_conversation_id" && (val === undefined || val === null)) return fmt.muted("(spawn: fresh session per run)");
  if (val === undefined || val === null) return fmt.muted("(none)");
  if (field === "originating_conversation_id" || field === "target_conversation_id") return sessions[String(val)] ?? String(val).slice(0, 7);
  if (field === "wake_creator") return val ? "on" : "off";
  if (field === "created_device_id") return String(val).slice(0, 8);
  if (field === "interval_ms" || field === "max_runtime_ms") return formatMs(val);
  if (field === "run_at") return new Date(val).toLocaleString();
  if (field === "event_filter") return val.event_type + (val.action ? `/${val.action}` : "");
  if (field === "prompt") {
    const firstLine = (String(val).split("\n").find((l) => l.trim()) ?? "").trim();
    const truncated = firstLine.length > 60 || String(val).trim() !== firstLine;
    return `"${firstLine.slice(0, 60)}${truncated ? "..." : ""}"`;
  }
  return String(val);
}

/** Print a trigger's edits, newest first: the newest page, or with `all` every page. */
export async function printTriggerHistory(
  newest: HistoryPage,
  opts: { id: string; all?: boolean; older: (before: number) => Promise<HistoryPage>; formatMs: (ms: number) => string },
): Promise<void> {
  const print = console.log;
  const edits = newest.edit_count ?? newest.revisions?.length ?? 0;
  print(`${c.cyan}${opts.id}${c.reset} ${c.bold}${newest.title}${c.reset} ${fmt.muted(`v${edits + 1}, ${edits} edit(s)`)}`);
  if (edits === 0) {
    print(fmt.muted("Never edited: still the version it was created with."));
    return;
  }
  // Each revision stores the BEFORE snapshot; its "after" is the next
  // revision's before, or the trigger's current fields for the newest. It is
  // carried from one page to the next, and so are the sessions' names.
  let after = newest.current;
  const sessions: Record<string, string> = {};
  const show = (field: string, snap: Snapshot) => showField(field, snap, sessions, opts.formatMs);
  for (let page = newest; ; ) {
    Object.assign(sessions, page.conversation_short_ids);
    for (const r of [...(page.revisions ?? [])].reverse()) {
      print(`\n${c.yellow}v${r.revision} -> v${r.revision + 1}${c.reset}  ${fmt.muted(new Date(r.created_at).toLocaleString())}  ${r.actor_name} ${fmt.muted(`via ${r.source}`)}`);
      for (const field of r.changed_fields) print(`  ${field}: ${show(field, r.before)} ${fmt.muted("->")} ${show(field, after)}`);
      after = r.before;
    }
    if (page.next_before === undefined) return;
    if (!opts.all) {
      print(`\n${fmt.muted(`${page.next_before - 1} older edit(s): cast trigger history ${opts.id} --all`)}`);
      return;
    }
    page = await opts.older(page.next_before);
  }
}
