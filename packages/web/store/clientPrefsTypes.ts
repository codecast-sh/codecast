// The shapes of the per-user client preferences the store keeps in
// clientState: view prefs, saved views, layouts, dismissals and tips. The ui
// bag (ClientUI) stays in inboxStore.ts, beside the LWW key registry and the
// chokepoint that read its synced view keys. Types only; inboxStore re-exports
// these, so importers name the store.
import type { WorkbenchSnapshot } from "./workbench";

export type TaskViewPrefs = {
  status?: string;
  statuses?: string;
  completed?: string;
  view?: "list" | "kanban";
  group?: string;
  sort?: string;
  dir?: string;
  priority?: string;
  label?: string;
  assignee?: string;
  session?: string;
  project?: string;
  hide_agent?: boolean;
  source?: string;
  /** Tracker filter: a comma list of tracker ids ("codecast", "github", ...). */
  tracker?: string;
  /** Narrows one picked tracker to a repository, team or project (lib/taskTracker trackerScopesOf). */
  tracker_scope?: string;
  /** Kanban column order (status ids), set by dragging column headers. */
  kanban_order?: string[];
};

export type DocViewPrefs = {
  doc_type?: string;
  group?: string;
  sort?: string;
  dir?: string;
  project?: string;
  label?: string;
  source?: string;
  scope?: string;
};

export type PlanViewPrefs = {
  source?: string;
};

export type SavedView = {
  id: string;
  name: string;
  page: "tasks" | "docs" | "plans";
  prefs: TaskViewPrefs | DocViewPrefs | PlanViewPrefs;
  team_id?: string;
  created_at: number;
};

/**
 * A saved view as it now lives on the server (convex/savedViews.ts). The legacy
 * SavedView above is the client_state shape these were kept in before they could
 * be shared; useSyncSavedViews migrates those across once and then they are gone.
 */
export type SavedViewRow = {
  _id: string;
  client_key?: string;
  user_id?: string;
  team_id?: string;
  name: string;
  // "workspace" = a layout workbench: the saved arrangement of the chrome
  // itself (store/workbench.ts), riding the same rows as the list views.
  page: "tasks" | "docs" | "plans" | "decisions" | "workspace";
  prefs: TaskViewPrefs | DocViewPrefs | PlanViewPrefs | WorkbenchSnapshot;
  /** Visible to the whole team's rail, not just its author's. */
  shared?: boolean;
  icon?: string;
  color?: string;
  /** Enrichment from webList — who authored a view you did not. */
  owner_name?: string;
  owner_image?: string;
  is_mine?: boolean;
  created_at: number;
  updated_at: number;
};

// The inbox panel's session-ordering modes. "grouped" = status sections;
// "recent" = flat, newest-first by last activity (updated_at) — reshuffles as
// sessions work; "time" = flat, newest-first by creation (started_at) — a
// stable chronology that doesn't move; "bucket" = sections per manual label;
// "plan" = sections per plan; "trigger" = trigger-first — every armed trigger
// (and loop/subagent) is a group header with the sessions it drives beneath;
// "machine" = sections per machine the session runs on; "browser" = only the
// sessions with a browser tab open, each with its tabs; "priorities" = the
// status sections, each sorted by the viewer's priority a session serves
// (store/priorityOrder).
export type InboxViewMode = "grouped" | "priorities" | "recent" | "time" | "bucket" | "plan" | "project" | "goal" | "reports" | "trigger" | "machine" | "browser";

// The inbox's two arrangement prefs (ui.inbox_group, ui.inbox_sort), read
// through resolveInboxArrange (store/inboxArrange), which falls back to the
// legacy inbox_view_mode until they are written. Group decides the sections;
// sort orders the sessions inside each one ("bucket" groups by label).
export type InboxGroup = "none" | "status" | "bucket" | "plan" | "project" | "goal" | "reports" | "trigger" | "machine" | "browser";
export type InboxSort = "recent" | "created" | "priority";
// The Project view's sessions with no project: split by repo folder (the
// default) or gathered in one "other" group (ui.inbox_no_project, read
// through resolveNoProjectGrouping in store/inboxArrange).
export type NoProjectGrouping = "folder" | "together";

export type ClientLayouts = {
  dashboard?: { sidebar: number; main: number };
  inbox?: { main: number; sidebar: number };
  conversation_diff?: { content: number; diff: number };
  file_diff?: { tree: number; content: number };
  /** A scope page's seam between its conversation and the panel beside it, in percent. */
  org?: { conversation: number; company: number };
  /** The Org screen's detail panel beside the canvas, in percent of the screen's width. */
  org_detail?: { detail: number };
};

export type ClientDismissed = {
  // The native app nudges (NativeAppBanner): one permanent opt-out per app.
  desktop_app?: boolean;
  ios_app?: boolean;
  has_used_desktop?: boolean;
  // One Mac's desktop app may notify (by device id), as that app last read it
  // (hooks/useSetupProgress), so a browser tab does not ask again.
  [k: `mac_notifies_${string}`]: boolean | number | undefined;
  // User chose "stay in browser" from the open-in-desktop hand-off; suppresses
  // the auto-redirect from then on (synced per-user across browsers).
  prefer_browser_links?: boolean;
  setup_prompt?: number;
  // "Your coworkers' team is on codecast" (TeamDomainBanner): a week's snooze.
  team_domain?: number;
  // Admin's "let coworkers find this team" card in the team feed: 30-day snooze.
  team_findable_nudge?: number;
  cli_offline?: number;
  // Legacy per-device machine-wait dismiss timestamps (kept for persisted
  // clientState compatibility; stuck machines now use machine_waits_banner).
  [k: `machine_wait_${string}`]: number | undefined;
  tmux_missing?: number;
  team_sharing_prompt?: number;
  // Onboarding strip after the first sync: "decide what syncs and what your
  // team sees" (SharingSetupBanner). Stamped when taken or dismissed.
  sharing_setup?: number;
  // Blocked-sessions banner snooze for account blocks (24h, cross-device).
  blocked_sessions_banner?: number;
  // Blocked-sessions banner snooze for stuck-machine waits (24h, cross-device,
  // kept separate from blocked_sessions_banner so snoozing a stuck machine
  // never hides a fresh account-limit or login outage).
  machine_waits_banner?: number;
  // That banner dismissed for good, and when: it opens only from the header
  // pill until the person turns it back on there (0).
  blocked_banner_off?: number;
  // "Turn on desktop notifications" nudge X (timestamp snooze; a missed
  // message overrides it — lib/notificationNudge.ts).
  notif_nudge?: number;
  // "Set up account switching" promo inside that banner — permanent opt-out.
  cc_accounts_promo?: boolean;
  // "New agent features" upsell — one stamp per snippet slug the user enabled
  // or dismissed from the intro (timestamp; cross-device via per-key LWW).
  [k: `snippet_intro_${string}`]: number | undefined;
  // Setup nudge strip (lib/setupProgress): per step, when it was last
  // dismissed and how many times, so each dismiss holds longer.
  [k: `setup_nudge_${string}`]: number | undefined;
  // The sidebar's setup meter dismissed, and when: it stays gone. The older
  // setup_meter is a press of "Hide for a week", which still runs out.
  setup_meter_dismissed?: number;
  setup_meter?: number;
  // The /priorities call banner closed (CallLiveLine): the end time of the call
  // it named, so that call stays gone and the next call shows.
  priority_call_line?: number;
  // A failed `cast send` the person resent (lib/failedSend), by the call's
  // id: every copy of that card, on every device, reads "Resent" from here.
  [k: `resent_send_${string}`]: number | undefined;
};

export type ClientTips = {
  seen?: string[];
  dismissed?: string[];
  completed?: string[];
  level?: 'all' | 'subtle' | 'none';
  _inlineSuppressed?: boolean;
};

/** The Decisions list's view, as stored in the ui bag and a saved view (lib/decisions/decisionRows viewFields). */
export type DecisionViewPrefs = Record<string, string>;

/** What the decision feeds stamp on a row for the Decisions list (convex lib/decisionRowFacts, decisionTeamList). */
export type DecisionRowStamps = {
  /** Its task's project: the area the list filters and groups by. */
  area_project_id?: string | null;
  /** The flow whose run asked it; null for a session's own question. */
  source_flow?: string | null;
  /** Its problem's findings, and the people they reached (the task's cause); null when it is about no problem. */
  problem_findings?: number | null;
  problem_reach?: number | null;
  /** The workspace the Team view read it from (decisionTeamList.listForTeam); that feed prunes by it. */
  team_workspace?: string;
};

/** Interface language slice of ClientUI: stamped across devices and mirrored in criticalUiPrefs for zero-flash first paint. */
export type LocaleClientUI = {
  locale?: import("@codecast/shared/i18n").AppLocale;
};
