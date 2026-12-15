"use client";

import * as React from "react";
import { sessionIdentity } from "../../lib/sessionIdentity";
import { identityPrefsNow } from "../../hooks/useIdentityPrefs";
import { useRolesAndPeopleOptions } from "../../hooks/useRolesAndPeopleOptions";
import {
  Archive,
  Bot,
  Check,
  Clock,
  Copy,
  CornerDownRight,
  Cpu,
  ExternalLink,
  SunDim,
  FileText,
  Forward,
  Link as LinkIcon,
  MailOpen,
  Moon,
  Pencil,
  Smile,
  Smartphone,
  Pin,
  PinOff,
  X,
  Star,
  Tag,
  Trash2,
  User,
  CheckCircle2,
  CircleDot,
  ArrowUp,
  RefreshCw,
  Hourglass,
  Link2,
  Lock,
  Target,
  Users,
} from "lucide-react";
import { toast } from "sonner";
import { isDimmed } from "@codecast/shared/contracts";
import { CtxItem, CtxHeader, CtxLabel, CtxMenuClose, CtxSeparator, CtxSub, CtxSubTrigger, CtxSubContent } from "../ui/context-menu";
import { useMenuTarget } from "../../lib/hoverTarget";
import { SessionAccountLine } from "../conversation/SessionAccountLabel";
import {
  PRIORITY_OPTIONS,
  PLAN_STATUS_OPTIONS,
  DOC_TYPE_OPTIONS,
  DOC_RETYPE_OPTIONS,
  type EntityOption,
} from "./entityOptions";
import { statusByKey, statusEntityOptions, statusWriteFields, taskStatusKey, useTeamTaskStatusList } from "../../lib/taskStatuses";
import {
  useInboxStore,
  sortLabels,
  convBucketMap,
  isFavoriteInStore,
  type InboxSession,
  type TaskItem,
  type DocItem,
} from "../../store/inboxStore";
import { setTaskParent, updateTasksAsOne } from "../../lib/taskActions";
import { animatedCloseSessions, animatedSetSessionRest, toggleSessionsLikeFirst, undoAsOne } from "../../store/undoActions";
import { gestureToast } from "../../store/undoStack";
import { workspaceChoices } from "../../lib/sessionWorkspace";
import { counted } from "../../store/undo/labels";
import { copyToClipboard, shareOrigin, cn } from "../../lib/utils";
import { openForwardToChat } from "../../lib/forwardToChat";
import { useTeamFeature } from "../../lib/teamFeatures";
import { getLabelColor } from "../../lib/labelColors";
import { canControlModel } from "../../lib/modelSwitch";
import { isSessionKilled, isSessionSetAside } from "../../lib/sessionRetirement";
import { KillSelection } from "../BulkMoveSessions";
import { teamMembersOf } from "../../lib/activeTeam";
import { priorityMoveTargets, type PriorityTargetGroup } from "../../lib/priorityMoveTargets";
import { priorityWrites } from "../../lib/priorityWrites";
import { priorityOfTask } from "../../lib/taskPriorityLink";
import { activeWorkspaceKey, workspaceRefOf, type WorkspaceKey } from "../../lib/workspaceScope";
import { workspaceRows } from "../../hooks/useWorkspaceCollection";
import type { PriorityRow } from "@codecast/shared/contracts/priorities";

// Menu CONTENT per object type — the items every right-click surface renders
// inside a <ContextMenu>. Verbs call the same store actions the command
// palette calls, so the two can never disagree; enumerable picks (status,
// priority, type) are inline submenus, while search-shaped picks (assign to a
// big roster, labels, parent, model) hand off to the palette's drill-in mode.
//
// Payload rule: components read the store imperatively inside handlers
// (useInboxStore.getState()) and take one-shot snapshots for submenu data —
// a menu lives for seconds, so it never needs live subscriptions.

const openPaletteMode = (targets: any[], targetType: "task" | "doc" | "plan" | "session", mode: string) =>
  useInboxStore.getState().openPalette({ targets, targetType, mode });

/** "Send to chat…" next to an object's Copy link — same URL, forwarded through
 *  the palette's channel picker. Renders nothing when the team has chat off. */
export function ForwardCtxItem({ url, label }: { url: string; label: string }) {
  const chatOn = useTeamFeature("chat");
  if (!chatOn) return null;
  return (
    <CtxItem icon={Forward} onSelect={() => openForwardToChat({ url, label })}>
      Send to chat…
    </CtxItem>
  );
}

/** "Move to workspace": Personal and each of the owner's teams, the current one
 *  checked. Only on the viewer's own session; the server checks the rest. */
function MoveToWorkspaceSubmenu({ session }: { session: InboxSession }) {
  // One-shot snapshot, like the labels: teams don't churn while a menu is open.
  const choices = React.useMemo(() => {
    const s = useInboxStore.getState();
    return workspaceChoices(session, s.teams as any, s.currentUser?._id);
  }, [session]);
  if (!choices || choices.length < 2) return null;
  return (
    <CtxSub>
      <CtxSubTrigger icon={Users}>Move to workspace</CtxSubTrigger>
      <CtxSubContent className="min-w-[190px]">
        {choices.map((c) => (
          <CtxItem
            key={c.teamId ?? "personal"}
            icon={c.teamId ? Users : Lock}
            trailing={c.current ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
            onSelect={() => {
              if (c.current) return;
              gestureToast(`Moved to ${c.name}`, () => useInboxStore.getState().moveSessionToWorkspace(session._id, c.teamId));
            }}
          >
            {c.name}
          </CtxItem>
        ))}
      </CtxSubContent>
    </CtxSub>
  );
}

const PRIORITY_WRITES = priorityWrites((message) => toast.error(message));

/** The viewer's open priorities a session or task can move to: in every workspace they hold, or only `workspace`, the active one first. One-shot, like the labels. */
function priorityTargetsNow(workspace?: string): { groups: PriorityTargetGroup[]; rows: PriorityRow[] } {
  const s = useInboxStore.getState();
  const viewer = s.currentUser?._id ? String(s.currentUser._id) : null;
  const keys = workspace ? [workspace] : [...((s.teams ?? []) as Array<{ _id: string }>).map((t) => `team:${t._id}`), ...(viewer ? [`user:${viewer}`] : [])];
  const rows = keys.flatMap((k) => workspaceRows<PriorityRow>("priorities", (s.priorities ?? {}) as Record<string, PriorityRow>, k as WorkspaceKey));
  return { rows, groups: priorityMoveTargets(rows, activeWorkspaceKey(s.clientState.ui?.active_team_id, viewer), workspace) };
}

function workspaceLabel(workspace: string): string {
  const ref = workspaceRefOf({ workspace });
  if (ref?.kind !== "team") return "Personal";
  return ((useInboxStore.getState().teams ?? []) as Array<{ _id?: string; name?: string }>).find((t) => t?._id === ref.id)?.name ?? "Team";
}

/** "Move to priority": the viewer's open priorities by rank, the one it is on checked; workspaces named only when there are several. */
function MoveToPrioritySubmenu({
  groups,
  current,
  onPick,
  onRemove,
}: {
  groups: PriorityTargetGroup[];
  /** The _id of the priority it is on. */
  current?: string | null;
  onPick: (shortId: string, title: string) => void;
  /** Takes it off the priority it is on, named by `title` (which may be done or asleep, so not in the list). */
  onRemove?: { title: string; run: () => void };
}) {
  if (groups.length === 0) return null;
  return (
    <CtxSub>
      <CtxSubTrigger icon={Target}>Move to priority</CtxSubTrigger>
      <CtxSubContent className="min-w-[220px] max-w-[340px]">
        {groups.map((g) => (
          <React.Fragment key={g.workspace}>
            {groups.length > 1 && <CtxLabel>{workspaceLabel(g.workspace)}</CtxLabel>}
            {g.targets.map((t) => (
              <CtxItem
                key={t.shortId}
                leading={<span className="w-6 shrink-0 text-sol-text-dim tabular-nums">#{t.rank}</span>}
                trailing={current === t.id ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
                onSelect={() => { if (current !== t.id) onPick(t.shortId, t.title); }}
              >
                <span className="truncate">{t.title}</span>
              </CtxItem>
            ))}
          </React.Fragment>
        ))}
        {onRemove && (
          <>
            <CtxSeparator />
            <CtxItem icon={X} onSelect={onRemove.run}><span className="truncate">Take off {onRemove.title}</span></CtxItem>
          </>
        )}
      </CtxSubContent>
    </CtxSub>
  );
}

/** A task's "Move to priority": the viewer's priorities in its workspace; a selection moves every task in it. */
function TaskMoveToPriority({ tasks, label }: { tasks: TaskItem[]; label: string }) {
  const workspace = (tasks[0] as any)?.workspace as string | undefined;
  const { groups, rows } = React.useMemo(() => priorityTargetsNow(workspace), [workspace]);
  // Each task's priority, when it is the viewer's: the one a move takes it off, and the one checked for a single task.
  const fromOf = React.useMemo(() => {
    const out = new Map<string, PriorityRow | null>();
    for (const t of tasks) {
      const p = priorityOfTask(rows, t as any);
      out.set(t.short_id, p?.mine ? p : null);
    }
    return out;
  }, [tasks, rows]);
  if (!workspace || tasks.some((t) => (t as any).workspace !== workspace)) return null;
  const single = tasks.length === 1 ? fromOf.get(tasks[0].short_id) : null;
  return (
    <MoveToPrioritySubmenu
      groups={groups}
      current={single ? String(single._id) : null}
      onPick={(to, title) => {
        for (const t of tasks) PRIORITY_WRITES.moveTask(t.short_id, fromOf.get(t.short_id)?.short_id ?? "", to);
        toast.success(`${label} → ${title}`);
      }}
    />
  );
}

/** A session's "Move to priority": any of the viewer's open priorities; "Take off <title>" when it is on one of theirs, open or not. */
function SessionMoveToPriority({ session }: { session: InboxSession }) {
  const { groups, rows } = React.useMemo(() => priorityTargetsNow(), []);
  const on = session.priority_id ? rows.find((r) => String(r._id) === String(session.priority_id) && r.mine) ?? null : null;
  return (
    <MoveToPrioritySubmenu
      groups={groups}
      current={on ? String(on._id) : null}
      onPick={(to, title) => {
        PRIORITY_WRITES.moveSession(session._id, on?.short_id ?? "", to);
        toast.success(`Moved to ${title}`);
      }}
      onRemove={on ? {
        title: on.title,
        run: () => {
          PRIORITY_WRITES.sessionNotThis(session._id, on.short_id);
          toast.success(`Took it off ${on.title}`);
        },
      } : undefined}
    />
  );
}

function OptionSubmenu({
  icon,
  label,
  options,
  currentKey,
  onPick,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  options: EntityOption[];
  currentKey?: string;
  onPick: (key: string) => void;
}) {
  return (
    <CtxSub>
      <CtxSubTrigger icon={icon}>{label}</CtxSubTrigger>
      <CtxSubContent className="min-w-[180px]">
        {options.map((o) => (
          <CtxItem
            key={o.key}
            icon={o.icon}
            iconClassName={o.color}
            className={!o.icon ? o.color : undefined}
            trailing={currentKey === o.key ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
            onSelect={() => onPick(o.key)}
          >
            {o.label}
          </CtxItem>
        ))}
      </CtxSubContent>
    </CtxSub>
  );
}

// ---------------------------------------------------------------- tasks

export function TaskMenuItems({
  tasks,
  onOpen,
}: {
  tasks: TaskItem[];
  /** Single-task open; surfaces route differently (list vs project scope). */
  onOpen?: (task: TaskItem) => void;
}) {
  const single = tasks.length === 1 ? tasks[0] : null;
  const count = tasks.length;
  const bulkLabel = single ? single.short_id : `${count} tasks`;
  // One-shot roster snapshot: the assign submenu doesn't need live presence.
  // People and roles come from the one list every picker shares.
  const members = React.useMemo(() => teamMembersOf(useInboxStore.getState()), []);
  const { people, roles } = useRolesAndPeopleOptions(members);
  const assignOptions = React.useMemo(() => [...people, ...roles], [people, roles]);
  // The team's status vocabulary (a context-menu selection is always one
  // workspace's rows, so the first task's team speaks for the set).
  const taskStatuses = useTeamTaskStatusList((tasks[0] as any)?.team_id);
  const statusOptions = React.useMemo(() => statusEntityOptions(taskStatuses), [taskStatuses]);

  // One undo named for the change; terminal moves route through the close
  // gateway so a parent with open subtasks gets the shared dialog.
  const applyAll = (fields: Record<string, any>) => updateTasksAsOne(tasks.map((t) => t.short_id), fields);

  const setStatus = (key: string) => {
    const target = statusByKey(taskStatuses, key);
    if (!target) return;
    if (!applyAll(statusWriteFields(target)).needsConfirm) toast.success(`${bulkLabel} → ${target.name}`);
  };

  const hasParent = tasks.some((t) => (t as any).parent_id);

  return (
    <>
      {single && <CtxHeader title={single.title || single.short_id} id={single.short_id} />}
      {!single && <CtxHeader title={`${count} tasks selected`} />}
      {single && onOpen && (
        <>
          <CtxItem icon={ExternalLink} onSelect={() => onOpen(single)}>Open</CtxItem>
          <CtxItem icon={ExternalLink} onSelect={() => window.open(`/tasks/${single._id}`, "_blank")}>
            Open in new tab
          </CtxItem>
          <CtxSeparator />
        </>
      )}
      <OptionSubmenu
        icon={CircleDot}
        label="Status"
        options={statusOptions}
        currentKey={single ? taskStatusKey(single as any, taskStatuses) : undefined}
        onPick={setStatus}
      />
      <OptionSubmenu
        icon={ArrowUp}
        label="Priority"
        options={PRIORITY_OPTIONS}
        currentKey={(single as any)?.priority}
        onPick={(key) => {
          applyAll({ priority: key });
          toast.success(`${bulkLabel} priority → ${PRIORITY_OPTIONS.find((o) => o.key === key)?.label ?? key}`);
        }}
      />
      <TaskMoveToPriority tasks={tasks} label={bulkLabel} />
      <CtxSub>
        <CtxSubTrigger icon={User}>Assign</CtxSubTrigger>
        <CtxSubContent className="min-w-[190px]">
          {assignOptions.map((o, i) => (
            <React.Fragment key={o.key}>
              {o.section && assignOptions[i - 1]?.section !== o.section && <CtxHeader title={o.section} />}
              <CtxItem
                trailing={single && (single as any).assignee === o.key ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
                onSelect={() => {
                  applyAll({ assignee: o.key });
                  toast.success(`Assigned to ${o.label}`);
                }}
              >
                <span className="inline-flex items-center gap-2 min-w-0">{o.face}<span className="truncate">{o.label}</span>{o.hint && <span className="text-sol-text-dim">{o.hint}</span>}</span>
              </CtxItem>
            </React.Fragment>
          ))}
          {assignOptions.length > 0 && <CtxSeparator />}
          <CtxItem
            onSelect={() => {
              applyAll({ assignee: null });
              toast.success("Unassigned");
            }}
          >
            Unassign
          </CtxItem>
        </CtxSubContent>
      </CtxSub>
      <CtxItem icon={Tag} onSelect={() => openPaletteMode(tasks, "task", "labels")}>Labels…</CtxItem>
      <CtxItem icon={CornerDownRight} onSelect={() => openPaletteMode(tasks, "task", "parent")}>Set parent…</CtxItem>
      <CtxItem icon={Hourglass} onSelect={() => openPaletteMode(tasks, "task", "blocker")}>Add blocker…</CtxItem>
      <CtxItem icon={Link2} onSelect={() => openPaletteMode(tasks, "task", "related")}>Link related task…</CtxItem>
      {hasParent && (
        <CtxItem
          icon={CornerDownRight}
          onSelect={() => {
            undoAsOne(`Removed the parent of ${counted(count, "task")}`, () => {
              for (const t of tasks) if ((t as any).parent_id) setTaskParent(t.short_id, "");
            });
            toast.success("Parent removed");
          }}
        >
          Remove parent
        </CtxItem>
      )}
      <CtxItem icon={Bot} onSelect={() => openPaletteMode(tasks, "task", "agent_run")}>Start agent run…</CtxItem>
      {single && (
        <>
          <CtxSeparator />
          <CtxItem
            icon={Copy}
            onSelect={() => {
              copyToClipboard(single.short_id);
              toast.success(`Copied ${single.short_id}`);
            }}
          >
            Copy ID
          </CtxItem>
          <CtxItem
            icon={LinkIcon}
            onSelect={() =>
              copyToClipboard(`${shareOrigin()}/tasks/${single._id}`).then(() => toast.success("Link copied"))
            }
          >
            Copy link
          </CtxItem>
          <ForwardCtxItem url={`${shareOrigin()}/tasks/${single._id}`} label="task" />
        </>
      )}
      <CtxSeparator />
      <CtxItem danger icon={Trash2} onSelect={() => setStatus("dropped")}>
        {single ? "Drop task" : `Drop ${count} tasks`}
      </CtxItem>
    </>
  );
}

// ---------------------------------------------------------------- docs

export function DocMenuItems({
  docs,
  onOpen,
}: {
  docs: DocItem[];
  onOpen?: (doc: DocItem) => void;
}) {
  const single = docs.length === 1 ? docs[0] : null;

  return (
    <>
      {single && <CtxHeader title={(single as any).display_title || single.title || "Untitled"} />}
      {!single && <CtxHeader title={`${docs.length} documents selected`} />}
      {single && onOpen && (
        <>
          <CtxItem icon={ExternalLink} onSelect={() => onOpen(single)}>Open</CtxItem>
          <CtxItem icon={ExternalLink} onSelect={() => window.open(`/docs/${single._id}`, "_blank")}>
            Open in new tab
          </CtxItem>
          <CtxSeparator />
        </>
      )}
      <OptionSubmenu
        icon={FileText}
        label="Type"
        options={DOC_RETYPE_OPTIONS}
        currentKey={(single as any)?.doc_type}
        onPick={(key) => {
          const { updateDoc } = useInboxStore.getState();
          undoAsOne(`Changed the type of ${counted(docs.length, "document")}`, () => {
            for (const d of docs) updateDoc(d._id, { doc_type: key });
          });
          toast.success(`Type → ${DOC_TYPE_OPTIONS.find((o) => o.key === key)?.label ?? key}`);
        }}
      />
      {single && (
        <CtxItem
          icon={Star}
          onSelect={() => {
            useInboxStore.getState().pinDoc(single._id, !(single as any).pinned);
            toast.success((single as any).pinned ? "Unstarred" : "Starred");
          }}
        >
          {(single as any).pinned ? "Unstar document" : "Star document"}
        </CtxItem>
      )}
      <CtxItem icon={Tag} onSelect={() => openPaletteMode(docs, "doc", "labels")}>Labels…</CtxItem>
      {single && (
        <>
          <CtxSeparator />
          <CtxItem
            icon={Copy}
            onSelect={() => {
              copyToClipboard(single._id);
              toast.success("Copied ID");
            }}
          >
            Copy ID
          </CtxItem>
          <CtxItem
            icon={LinkIcon}
            onSelect={() =>
              copyToClipboard(`${shareOrigin()}/docs/${single._id}`).then(() => toast.success("Link copied"))
            }
          >
            Copy link
          </CtxItem>
          <ForwardCtxItem url={`${shareOrigin()}/docs/${single._id}`} label="doc" />
        </>
      )}
      <CtxSeparator />
      <CtxItem
        danger
        icon={Archive}
        onSelect={() => {
          const { archiveDoc } = useInboxStore.getState();
          undoAsOne(`Archived ${counted(docs.length, "document")}`, () => {
            for (const d of docs) archiveDoc(d._id);
          });
        }}
      >
        {single ? "Archive document" : `Archive ${docs.length} documents`}
      </CtxItem>
    </>
  );
}

// ---------------------------------------------------------------- plans

export function PlanMenuItems({
  plan,
  onOpen,
}: {
  plan: { _id: string; short_id?: string; status?: string; title?: string };
  onOpen?: () => void;
}) {
  const shortId = plan.short_id || plan._id;
  return (
    <>
      <CtxHeader title={plan.title || shortId} id={plan.short_id} />
      {onOpen && (
        <>
          <CtxItem icon={ExternalLink} onSelect={onOpen}>Open</CtxItem>
          <CtxSeparator />
        </>
      )}
      <OptionSubmenu
        icon={CircleDot}
        label="Status"
        options={PLAN_STATUS_OPTIONS}
        currentKey={plan.status}
        onPick={(key) => {
          useInboxStore.getState().updatePlan(shortId, { status: key });
          toast.success(`Plan → ${PLAN_STATUS_OPTIONS.find((o) => o.key === key)?.label ?? key}`);
        }}
      />
      <CtxSeparator />
      <CtxItem
        icon={Copy}
        onSelect={() => {
          copyToClipboard(shortId);
          toast.success(`Copied ${shortId}`);
        }}
      >
        Copy ID
      </CtxItem>
      <CtxItem
        icon={LinkIcon}
        onSelect={() => copyToClipboard(`${shareOrigin()}/plans/${plan._id}`).then(() => toast.success("Link copied"))}
      >
        Copy link
      </CtxItem>
      <ForwardCtxItem url={`${shareOrigin()}/plans/${plan._id}`} label="plan" />
    </>
  );
}

// ---------------------------------------------------------------- sessions

export function SessionMenuItems({
  session,
  isForeign,
  onOpen,
  onKill,
  onClose,
  onStash,
  onDefer,
  onRename,
  onPickCharacter,
  extra,
}: {
  session: InboxSession;
  /** Teammate's session — read-only row, so triage verbs hide. */
  isForeign?: boolean;
  /** Items the surface adds after Label (the inbox: "Move to machine"). */
  extra?: React.ReactNode;
  onOpen?: () => void;
  /** Overrides so cards keep their slide-out animations and trigger notices. */
  onKill?: () => void;
  onClose?: () => void;
  onStash?: () => void;
  onDefer?: () => void;
  onRename?: () => void;
  /** Opens the character picker for this session (session-characters.md S2). */
  onPickCharacter?: () => void;
}) {
  const id = session._id;
  // While this menu is open its chords act on this session (on a teammate's,
  // only the ones that change nothing, like Copy link); one that acts closes
  // the menu.
  const closeMenu = React.useContext(CtxMenuClose);
  useMenuTarget([id], closeMenu ?? undefined, { foreign: !!isForeign });
  const prefs = identityPrefsNow();
  // The card's row can predate a toggle; the store says what the star shows now.
  const isFavorite = isFavoriteInStore(useInboxStore.getState(), id);
  // One-shot snapshots — labels don't churn while a menu is open.
  const labels = React.useMemo(() => sortLabels(useInboxStore.getState().buckets as any), []);
  const currentBucketId = React.useMemo(
    () => convBucketMap(useInboxStore.getState().bucketAssignments)[id],
    [id],
  );

  const copyLink = () =>
    copyToClipboard(`${shareOrigin()}/conversation/${id}`).then(() => toast.success("Link copied"));

  if (isForeign) {
    return (
      <>
        <CtxHeader title={session.title || "Session"} />
        <SessionAccountLine conversationId={id} className="px-2.5 pb-1.5 pt-0 text-meta" />
        {onOpen && <CtxItem icon={ExternalLink} onSelect={onOpen}>Open</CtxItem>}
        <CtxItem icon={ExternalLink} onSelect={() => window.open(`/conversation/${id}`, "_blank")}>
          Open in new tab
        </CtxItem>
        <CtxSeparator />
        <CtxItem icon={Copy} onSelect={() => { copyToClipboard(id); toast.success("Copied session ID"); }}>
          Copy session ID
        </CtxItem>
        <CtxItem icon={LinkIcon} shortcut="conv.copyLink" onSelect={copyLink}>Copy link</CtxItem>
      <ForwardCtxItem url={`${shareOrigin()}/conversation/${id}`} label="session" />
      </>
    );
  }

  return (
    <>
      <CtxHeader title={session.title || "Session"} />
      <SessionAccountLine conversationId={id} className="px-2.5 pb-1.5 pt-0 text-meta" />
      {onOpen && <CtxItem icon={ExternalLink} onSelect={onOpen}>Open</CtxItem>}
      <CtxItem icon={ExternalLink} onSelect={() => window.open(`/conversation/${id}`, "_blank")}>
        Open in new tab
      </CtxItem>
      <CtxSeparator />
      <CtxItem
        icon={MailOpen}
        shortcut="session.markUnread"
        onSelect={() => {
          useInboxStore.getState().markSessionUnread(id);
          toast.success("Marked unread");
        }}
      >
        Mark unread
      </CtxItem>
      <CtxItem
        icon={session.is_pinned ? PinOff : Pin}
        shortcut="session.pin"
        onSelect={() => {
          toggleSessionsLikeFirst([id], "pin");
        }}
      >
        {session.is_pinned ? "Unpin session" : "Pin session"}
      </CtxItem>
      <CtxItem
        icon={Star}
        shortcut="conv.favorite"
        onSelect={() => {
          toggleSessionsLikeFirst([id], "favorite");
        }}
      >
        {isFavorite ? "Remove from favorites" : "Add to favorites"}
      </CtxItem>
      <CtxSub>
        <CtxSubTrigger icon={Tag}>Label</CtxSubTrigger>
        <CtxSubContent className="min-w-[190px]">
          {labels.map((b: any) => {
            const color = getLabelColor(b.name || "");
            return (
              <CtxItem
                key={b._id}
                leading={<span className={cn("inline-block size-2 rounded-full shrink-0", color.dot)} />}
                trailing={currentBucketId === b._id ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
                onSelect={() => {
                  gestureToast(`Filed under "${b.name}"`, () => useInboxStore.getState().assignSessionToBucket(id, b._id));
                }}
              >
                {b.name}
              </CtxItem>
            );
          })}
          {currentBucketId && (
            <CtxItem
              onSelect={() => {
                gestureToast("Label removed", () => useInboxStore.getState().assignSessionToBucket(id, null));
              }}
            >
              Remove label
            </CtxItem>
          )}
          {(labels.length > 0 || currentBucketId) && <CtxSeparator />}
          <CtxItem shortcut="session.moveToBucket" onSelect={() => openPaletteMode([session], "session", "bucket")}>
            New label…
          </CtxItem>
        </CtxSubContent>
      </CtxSub>
      {extra}
      <CtxItem
        icon={Smartphone}
        onSelect={() => {
          toast.success("Opens on your phone next time you open Codecast there");
          useInboxStore.getState().handOffToPhone(id).catch((e: unknown) =>
            toast.error(e instanceof Error ? e.message : "Couldn't hand this session off"));
        }}
      >
        Handoff to Device
      </CtxItem>
      <MoveToWorkspaceSubmenu session={session} />
      <SessionMoveToPriority session={session} />
      {canControlModel(session.agent_type, session.session_id, session.model) && (
        <CtxItem icon={Cpu} onSelect={() => openPaletteMode([session], "session", "model")}>
          Change model &amp; effort…
        </CtxItem>
      )}
      {onPickCharacter && prefs.characters && (
        <CtxItem icon={Smile} onSelect={onPickCharacter}>
          {sessionIdentity(session).kind === "plain" ? "Give it a character\u2026" : "Change character\u2026"}
        </CtxItem>
      )}
      {onRename && (
        <CtxItem icon={Pencil} shortcut="session.rename" onSelect={onRename}>Rename</CtxItem>
      )}
      <CtxSeparator />
      <CtxItem icon={Copy} onSelect={() => { copyToClipboard(id); toast.success("Copied session ID"); }}>
        Copy session ID
      </CtxItem>
      <CtxItem icon={LinkIcon} shortcut="conv.copyLink" onSelect={copyLink}>Copy link</CtxItem>
      <ForwardCtxItem url={`${shareOrigin()}/conversation/${id}`} label="session" />
      <CtxSeparator />
      {isSessionSetAside(session) ? (
        <CtxItem icon={RefreshCw} onSelect={() => { useInboxStore.getState().restoreSession(id); toast.success("Restored to inbox"); }}>
          Restore session to inbox
        </CtxItem>
      ) : (
        <>
          <CtxItem
            icon={Archive}
            shortcut="session.stash"
            onSelect={onStash ?? (() => useInboxStore.getState().stashSession(id))}
          >
            Stash
          </CtxItem>
          <CtxItem
            icon={SunDim}
            shortcut="session.dim"
            onSelect={() => useInboxStore.getState().dimSession(id)}
          >
            {isDimmed(session) ? "Undim" : "Dim until something happens"}
          </CtxItem>
        </>
      )}
      {!isSessionKilled(session) && (
        <CtxItem icon={Clock} shortcut="session.snooze" onSelect={() => openPaletteMode([session], "session", "snooze")}>
          Snooze…
        </CtxItem>
      )}
      {!!session.inbox_snoozed_until && (
        <CtxItem icon={Clock} onSelect={() => useInboxStore.getState().wakeSnoozedSession(id)}>
          Move to Needs You now
        </CtxItem>
      )}
      {!isSessionSetAside(session) && (
        <>
          <CtxItem
            icon={Clock}
            shortcut="session.deferAdvance"
            onSelect={onDefer ?? (() => useInboxStore.getState().deferSession(id))}
          >
            Defer
          </CtxItem>
          <CtxItem
            icon={Moon}
            shortcut="session.dormantAdvance"
            onSelect={() => animatedSetSessionRest(id, "dormant")}
          >
            Sleeping — a machine wakes it
          </CtxItem>
          <CtxItem icon={CheckCircle2} onSelect={() => animatedSetSessionRest(id, "done")}>
            Mark done
          </CtxItem>
          <CtxItem icon={CircleDot} onSelect={() => animatedSetSessionRest(id, "needs_input")}>
            Mark needs you
          </CtxItem>
        </>
      )}
      {!isSessionSetAside(session) && (
        <CtxItem icon={X} shortcut="session.close" onSelect={onClose ?? (() => { void animatedCloseSessions([id]); })}>
          Close
        </CtxItem>
      )}
      {onKill && !isSessionKilled(session) && (
        <KillSelection sessions={[session]} onKill={onKill} onClear={() => {}} item label="Kill session" />
      )}
      {!session.persistent && (
        <CtxItem danger icon={Trash2} onSelect={() => openPaletteMode([session], "session", "session_delete")}>
          Delete session…
        </CtxItem>
      )}
    </>
  );
}
