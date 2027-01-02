import type { TriggerScopeFilter } from "@codecast/shared/contracts";
import { isTriggerEditable } from "../lib/triggerEditable";

/** The fields the triggers page's form edits (agentTasks.webUpdate's args). */
export type TriggerEdit = {
  prompt?: string;
  title?: string;
  mode?: string;
  agent_type?: string;
  /** "" takes the pin off (the server's rule), as it does for the command line. */
  cc_account?: string;
  claude_profile?: string;
  codex_profile?: string;
  opencode_profile?: string;
  project_path?: string;
  schedule_type?: "once" | "recurring" | "event";
  interval_ms?: number;
  run_at?: number;
  event_filter?: TriggerScopeFilter;
};

// Mirrors the server's applyTaskUpdate on the draft. The stored
// event_filter is the server's to write (it resolves the project's repo),
// so an event schedule only clears the cadence fields here.
export function applyTriggerEdit(draft: { agentTasks: Record<string, any>; foreignTriggers: Record<string, any> }, taskId: string, fields: TriggerEdit): boolean {
  const t = draft.agentTasks[taskId] ?? draft.foreignTriggers[taskId];
  if (t && !isTriggerEditable(t.status)) return false;
  if (!t) return true;
  if (fields.title !== undefined) t.title = fields.title.trim() || t.title;
  if (fields.prompt?.trim()) t.prompt = fields.prompt.trim();
  if (fields.mode !== undefined) t.mode = fields.mode === "apply" ? "apply" : "propose";
  if (fields.agent_type !== undefined) t.agent_type = fields.agent_type || "claude";
  if (fields.cc_account !== undefined) t.cc_account = fields.cc_account || undefined;
  if (fields.claude_profile !== undefined) t.claude_profile = fields.claude_profile || undefined;
  if (fields.codex_profile !== undefined) t.codex_profile = fields.codex_profile || undefined;
  if (fields.opencode_profile !== undefined) t.opencode_profile = fields.opencode_profile || undefined;
  if (fields.project_path !== undefined) t.project_path = fields.project_path || undefined;
  if (fields.schedule_type === "recurring" && fields.interval_ms) {
    t.schedule_type = "recurring";
    t.interval_ms = fields.interval_ms;
    t.run_at = fields.run_at ?? Date.now() + fields.interval_ms;
  } else if (fields.schedule_type === "event") {
    t.schedule_type = "event";
    t.run_at = undefined;
    t.interval_ms = undefined;
  } else if (fields.schedule_type === "once") {
    t.schedule_type = "once";
    t.run_at = fields.run_at ?? Date.now();
    t.interval_ms = undefined;
  } else if (fields.schedule_type === undefined) {
    if (fields.interval_ms !== undefined) t.interval_ms = fields.interval_ms;
    if (fields.run_at !== undefined) t.run_at = fields.run_at;
  }
  return true;
}
