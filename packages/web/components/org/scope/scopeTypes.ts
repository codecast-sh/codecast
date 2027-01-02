// The scope page's contracts (docs/architecture/scopes-and-feed.md F2, F3 and
// org-roles-standing.md T2). `org.scopeFeed`, `org.scopeSummary` and
// `org.brief` return these shapes; the page paints from them. Types live here
// so the fixture, the hooks and the tabs agree on one definition.
import type { GoalProgress } from "@codecast/shared/contracts/roleGoals";
import type { WorkState } from "@codecast/shared/contracts";
import type { RoleWake } from "@codecast/shared/contracts/rolePlaybook";
import type { OrgReportsTo, StateCounts } from "../orgTypes";
import { INITIATIVE_ACCENT } from "../../../lib/initiativeColors";

// "run" (docs/architecture/the-line.md L10): a task's or plan's passage along the line.
// "goal" and "call" (initiatives-projects-role-page.md I5): a moment on a
// goal's record, and a call that names a goal in scope.
export type FeedKind = "session" | "task" | "plan" | "doc" | "artifact" | "decision" | "update" | "commit" | "run" | "goal" | "call";
export const FEED_KINDS: FeedKind[] = ["session", "task", "plan", "doc", "artifact", "decision", "update", "commit", "run", "goal", "call"];

export type FeedActor = { name: string; image?: string; is_bot?: boolean };

export type FeedRow = {
  kind: FeedKind;
  id: string;
  short_id?: string;
  title: string;
  state?: string;
  actor?: FeedActor;
  updated_at: number;
  href: string;
  preview?: string;
  image_url?: string;
};

export type FeedPage = { rows: FeedRow[]; next_cursor?: string };

/** A sibling role that watches the same project or plan (F1 overlap warning). */
export type ScopeOverlap = {
  role_id: string;
  short_id: string;
  handle: string;
  name: string;
  project_ids: string[];
  plan_ids: string[];
};

export type ScopeSummary = {
  scope: { project_ids: string[]; plan_ids: string[] };
  projects: Array<{ id: string; title: string; short_id?: string; project_path?: string }>;
  plans: Array<{
    id: string; short_id: string; title: string; status: string; updated_at: number;
    progress: { total: number; done: number; in_progress: number; open: number };
  }>;
  tasks: { total: number; open: number; by_status: Record<string, number>; by_priority: Record<string, number> };
  sessions: StateCounts & { total: number };
  decisions: { open: number };
  overlaps: ScopeOverlap[];
  generated_at: number;
};

/** The switch as stored (org-staffing.md S23.1); read it through roleAutonomy.autonomyOn, never by the word. */
export type TrustStage = "understand" | "decide" | "direct";

/** Daily limits; an absent or null one is no limit. */
export type RoleCaps = { hands_per_day?: number | null; wakes_per_day?: number | null; tokens_per_day?: number | null };
export type RoleCounters = { day: string; hands: number; wakes: number; tokens: number };

export type BriefHand = {
  _id: string;
  short_id: string;
  title: string;
  state: WorkState;
  state_line: string | null;
  state_status: string | null;
  state_at: number | null;
  updated_at: number;
  task: { short_id: string; title: string; status: string; execution_status?: string; review_verdict?: string; review_note?: string } | null;
};

/** A goal of a person who reports to the role, as org.brief reads it off the
 *  live rows (org-roles-run-work.md R6; convex/orgGoals.ts). */
export type BriefGoal = GoalProgress & {
  text: string;
  priority: "high" | "medium" | "low" | null;
  raw: string;
  refs: Array<{ kind: "session" | "task" | "plan"; short_id: string; title: string; status: string; updated_at: number }>;
};
export type BriefPerson = {
  user_id: string;
  name: string;
  has_section: boolean;
  goals: BriefGoal[];
  sessions_changed: Array<{ _id: string; short_id: string; title: string; state: WorkState; state_line: string | null; updated_at: number }>;
  sessions_total: number;
  stalled_high: number;
};

export type BriefFacts = {
  scope: { projects: { id: string; title: string; short_id?: string }[]; plans: { id: string; short_id: string; title: string }[]; whole_workspace: boolean };
  tasks: ScopeSummary["tasks"];
  plans: ScopeSummary["plans"];
  hands: BriefHand[];
  /** The people who report to the role; empty when nobody does. */
  people?: BriefPerson[];
  changed: { kind: "task" | "plan"; short_id?: string; title: string; status: string; updated_at: number }[];
  changed_since: number;
  decisions: { open: number; answered_today: number };
  usage: { day: string; wakes: number; hands: number; tokens: number; caps: RoleCaps; uncounted_sessions: number };
  generated_at: number;
};

export type RoleBrief = {
  role: {
    _id: string; short_id: string; name: string; handle: string; status: string;
    trust: TrustStage; reports_to: OrgReportsTo; review_backend: string | null;
    authority: unknown[];
    standing_short_id: string | null; standing_conversation_id: string | null;
    checked_at: number | null;
    /** The role's routine (org-staffing.md S25), or null before provision. */
    routine: { _id: string; short_id: string | null; title: string; status: string; run_at: number | null; last_run_at: number | null; interval_ms: number | null; /** How the check runs as the role may tune it (S38). */ wake?: RoleWake } | null;
  };
  facts: BriefFacts;
  narrative: string;
  brief_doc_id: string | null;
  /** The brief exists and this person can't open it: `narrative` says so. */
  brief_closed?: boolean;
  charter: string;
  charter_doc_id: string | null;
  charter_closed?: boolean;
};

export type RoleDocKind = "brief" | "charter";

/** The first line of a brief's narrative: the state line the board shows. */
export function briefFirstLine(narrative: string | null | undefined): string {
  return (narrative ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 0) ?? "";
}

export const FEED_KIND_META: Record<FeedKind, { label: string; plural: string; color: string }> = {
  session: { label: "session", plural: "Sessions", color: "var(--sol-green)" },
  task: { label: "task", plural: "Tasks", color: "var(--sol-cyan)" },
  plan: { label: "plan", plural: "Plans", color: "var(--sol-magenta)" },
  doc: { label: "page", plural: "Pages", color: "var(--sol-blue)" },
  artifact: { label: "artifact", plural: "Artifacts", color: "var(--sol-orange)" },
  decision: { label: "decision", plural: "Decisions", color: "var(--sol-yellow)" },
  update: { label: "update", plural: "Updates", color: "var(--sol-violet)" },
  commit: { label: "commit", plural: "Commits", color: "var(--sol-text-muted)" },
  run: { label: "run", plural: "Runs", color: "var(--sol-green)" },
  goal: { label: "goal", plural: "Goals", color: INITIATIVE_ACCENT },
  call: { label: "call", plural: "Calls", color: "var(--sol-red)" },
};
