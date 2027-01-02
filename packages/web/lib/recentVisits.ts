// Resolves the store's persisted `recentVisits` entries (ids + label
// snapshots) into display rows. Titles derive LIVE from the store at render —
// the persisted entry only carries a fallback label for things that have since
// left the store — so renames never leave the rail stale (lib/liveEntities
// philosophy). Shared by the header RecentlyViewedMenu, the Ctrl+Tab
// RecentSwitcher and the command palette's "Recently Visited" group.
import { pathLabel } from "./pathLabel";
import { staleNavTitle } from "./navRegistry";
import { isModernStyle } from "./visualStyle";
import { placeTitle } from "./placeTitle";
import { channelDisplayName } from "./chatViews";
import { dmOtherIds } from "@codecast/shared/chat";
import { cleanTitle } from "./conversationProcessor";
import { sessionCardTitle } from "./sessionCard";
import { isHostedAgentType, workspaceFeatureEnabled } from "@codecast/shared/contracts";
import { convBucketMap, filterInboxScopeFromState, getProjectName } from "../store/inboxStore";
import type { RecentVisit } from "../store/recentVisitsList";
import { isForeignSession } from "./liveEntities";
import { activeTeamIdOf } from "./activeTeam";
import { formatShortDate } from "./utils";
import { featurePageRedirect } from "./teamFeatures";
import { isConvexId } from "./entityLinks";
import { teamMembersOf } from "./activeTeam";
import { changeRefOf } from "@codecast/shared/contracts/codeChange";
import { codeChangeInStore } from "./changes/inStore";

// What a visit points at, resolved live so a row can show the object's own
// detail (a task's status, a plan's progress, a label's session count).
export type VisitObjectType = "session" | "task" | "plan" | "doc" | "channel" | "label" | "project" | "change" | "page";

export type ResolvedVisit = {
  key: string;
  kind: RecentVisit["kind"];
  ts: number;
  title: string;
  objectType: VisitObjectType;
  // The live store row behind the visit (session, task, plan, doc, channel,
  // bucket). Absent when the store no longer holds it — the row then renders
  // from the title alone.
  entity?: any;
  // Sessions filed under a label / project view.
  sessionCount?: number;
  // Navigation payload — exactly one of these families is set, by kind.
  sessionId?: string;
  bucketId?: string;
  projectName?: string;
  projectPath?: string | null;
  path?: string;
};

function resolvePageObject(state: any, path: string): { objectType: VisitObjectType; entity?: any; title?: string } {
  const change = changeRefOf(path.match(/^\/changes\/([^/?#]+)/)?.[1]);
  if (change) {
    const row = codeChangeInStore(state, change);
    return { objectType: "change", entity: row, title: row?.title };
  }
  const m = path.match(/^\/(tasks|docs|plans|chat)\/([^/?#]+)/);
  if (!m) return { objectType: "page" };
  const [, kind, id] = m;
  // Without this every open channel is a tab called "Chat" — pathLabel can only
  // say what the PATH means, and a channel's name lives in the store. That is
  // exactly what this resolver is for. The name alone: every surface that shows
  // it (tab bar, recent menu, sidebar) already draws the hash as the row's icon.
  if (kind === "chat") {
    const channel = state.chatChannels?.[id];
    if (!channel) return { objectType: "channel" };
    if (channel.kind === "dm") {
      return {
        objectType: "channel",
        entity: channel,
        title: channelDisplayName(
          { name: "", kind: "dm", dmMemberIds: dmOtherIds(channel.dm_key, String(state.currentUser?._id ?? "")) },
          teamMembersOf(state),
        ),
      };
    }
    return { objectType: "channel", entity: channel, title: channel.name || undefined };
  }
  if (kind === "tasks") {
    const t = state.tasks?.[id] ?? Object.values(state.tasks ?? {}).find((t: any) => t._id === id || t.short_id === id);
    return { objectType: "task", entity: t, title: (t as any)?.title };
  }
  if (kind === "docs") {
    const d = state.docDetails?.[id] ?? state.docs?.[id];
    return { objectType: "doc", entity: d, title: d?.display_title ?? d?.title };
  }
  const p = state.plans?.[id] ?? Object.values(state.plans ?? {}).find((p: any) => p._id === id || p.short_id === id);
  return { objectType: "plan", entity: p, title: (p as any)?.title };
}

// Sessions per label and per project, counted once per resolve and only when
// a view visit is present — the counts are the detail line of those rows.
function countViewSessions(state: any) {
  const byBucket = new Map<string, number>();
  const byProject = new Map<string, number>();
  const bucketByConv = convBucketMap(state.bucketAssignments ?? {});
  for (const s of Object.values(filterInboxScopeFromState(state)) as any[]) {
    const bucket = bucketByConv[s._id];
    if (bucket) byBucket.set(bucket, (byBucket.get(bucket) ?? 0) + 1);
    const project = getProjectName(s.git_root, s.project_path);
    if (project !== "unknown") byProject.set(project, (byProject.get(project) ?? 0) + 1);
  }
  return { byBucket, byProject };
}

// What resolving several visits shares: the per-view session counts, built
// once and only when a visit needs it.
export type VisitResolveMemo = {
  counts?: ReturnType<typeof countViewSessions>;
};

/**
 * One visit as a display row, resolved live from the store, or null when it
 * is not a place this workspace can go: another team's session, an untitled
 * blank, a deleted label. The recents surfaces and the undo timeline
 * (lib/undoHistory) resolve through it, so a title and a scope rule are the
 * same everywhere. Pass one `memo` across a loop to count views once.
 */
export function resolveVisit(
  state: any,
  v: RecentVisit,
  opts?: { skipViews?: boolean },
  memo: VisitResolveMemo = {},
): ResolvedVisit | null {
  if (v.kind === "session") {
    const sess = state.sessions?.[v.key] ?? state.conversations?.[v.key];
    // A visit is somewhere you went, so the inbox scope does not apply: a
    // teammate's session opened from search stays in your history. What
    // drops is another team's work left in the cache from a workspace you
    // have since switched away from (routing: the row's team vs the one on
    // screen).
    const row = state.sessions?.[v.key];
    if (row && isForeignSession(row, state.conversations?.[v.key], state.currentUser?._id?.toString?.())
      && String(row.team_id ?? "") !== String(activeTeamIdOf(state) ?? "")) return null;
    // A session you just created has no title yet, but you opened it, so it
    // belongs in recents as "New session". Only an entry we can't name at all
    // (gone from the store, no label) is unrenderable.
    // A hosted conversation is named by the one rule every surface reads
    // (sessionCardTitle), so an untitled one shows what was asked, never a
    // stale "New conversation" label from its stub.
    const title = sess && isHostedAgentType(sess.agent_type)
      ? sessionCardTitle(sess)
      : cleanTitle(sess?.title || v.label || "") || (sess ? "New session" : "");
    // A client stub id the store no longer holds was either rekeyed to its
    // server id or abandoned before it was created: not a place to go back to.
    if (!sess && !isConvexId(v.key)) return null;
    if (!title) return null;
    return { key: v.key, kind: v.kind, ts: v.ts, title, objectType: "session", entity: sess, sessionId: v.key };
  }
  if (v.kind === "view") {
    if (opts?.skipViews) return null;
    const counts = (memo.counts ??= countViewSessions(state));
    if (v.key.startsWith("label:")) {
      const id = v.key.slice("label:".length);
      const bucket = state.buckets?.[id];
      const name = bucket?.name ?? v.label;
      // A deleted/archived label is no longer a place you can go.
      if (!name || bucket?.archived_at) return null;
      return {
        key: v.key, kind: v.kind, ts: v.ts, title: name, objectType: "label", entity: bucket,
        sessionCount: counts.byBucket.get(id) ?? 0, bucketId: id,
      };
    }
    // The key is the filter term ("app", "mc:<device>", "pr:3"); the label is
    // only how it read ("jb-m2-pro", "Top 3"), so reopening filters by the key.
    const term = v.key.slice("project:".length);
    return {
      key: v.key, kind: v.kind, ts: v.ts, title: v.label ?? term, objectType: "project",
      sessionCount: counts.byProject.get(term) ?? 0, projectName: term, projectPath: v.path ?? null,
    };
  }
  const path = v.path ?? v.key.slice("page:".length);
  // A Flows page while the workspace has Flows off is not a place to go back
  // to, whatever history holds.
  if (featurePageRedirect(path, workspaceFeatureEnabled(state.teams || [], state.clientState?.ui?.active_team_id, "line"))) return null;
  const obj = resolvePageObject(state, path);
  // A label stored under the other interface style's name for the page reads
  // this style's name (lib/navRegistry staleNavTitle). Modern names every
  // object page by its object, as its tab, crumbs and back control do
  // (lib/placeTitle).
  const title = obj.title ?? (isModernStyle() ? placeTitle(state, path) : null) ?? (v.label != null && !staleNavTitle(path, v.label, isModernStyle()) ? v.label : pathLabel(path));
  return { key: v.key, kind: v.kind, ts: v.ts, title, objectType: obj.objectType, entity: obj.entity, path };
}

export function resolveRecentVisits(
  state: any,
  limit: number,
  opts?: { skipViews?: boolean },
): ResolvedVisit[] {
  const out: ResolvedVisit[] = [];
  const memo: VisitResolveMemo = {};
  for (const v of (state.recentVisits ?? []) as RecentVisit[]) {
    if (out.length >= limit) break;
    const row = resolveVisit(state, v, opts, memo);
    if (row) out.push(row);
  }
  return out;
}

// The standalone URL a visit maps to, when one exists. Label/project visits
// are store filters with no URL of their own, so they get null (surfaces that
// need a URL leave them out).
export function visitHref(item: ResolvedVisit): string | null {
  if (item.sessionId) return `/conversation/${item.sessionId}`;
  if (item.bucketId || item.projectName) return null;
  return item.path ?? null;
}

export const VISIT_OBJECT_LABEL: Record<VisitObjectType, string> = {
  session: "Session",
  task: "Task",
  plan: "Plan",
  doc: "Doc",
  channel: "Channel",
  label: "Label",
  project: "Project",
  change: "Change",
  page: "Page",
};

export function visitObjectLabel(type: VisitObjectType): string {
  return VISIT_OBJECT_LABEL[type];
}

export function visitTimeAgo(ts: number): string {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return "now";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return formatShortDate(ts);
}
