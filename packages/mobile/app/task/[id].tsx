import {
  useState,
  useCallback,
  useMemo,
  useRef,
  useEffect } from "react";
import { StyleSheet, ScrollView, TouchableOpacity, View as RNView, ActivityIndicator, type TextInput as RNTextInput } from 'react-native';
import { Text as RNText, TextInput } from '@/components/Themed';
import { useLocalSearchParams, useRouter } from "expo-router";
import FontAwesome from "@expo/vector-icons/FontAwesome";
import { Theme, Spacing, themedStyles, useTheme } from "@/constants/Theme";
import { Mono } from "@/constants/fonts";
import { ObjectHeader, ObjectMissing } from "@/components/objects/ObjectParts";
import { FlowContext } from "@/components/flow/FlowContext";
import { useInboxStore, type TaskItem } from "@codecast/web/store/inboxStore";
import { directChildren, isActiveTask, subtaskProgressOf, waitTone, type WaitTone } from "@codecast/shared/tasks";
import { createTaskAndAdopt, openSubtasksOf } from "@codecast/web/lib/taskActions";
import { useSyncTaskDetail, useTaskComments } from "@codecast/web/hooks/useSyncTasks";
import { useCoarseNow } from "@codecast/web/hooks/useCoarseNow";
import { useRepoObject } from "@codecast/web/hooks/useRepoObject";
import { useFeedLoading } from "@/hooks/useSyncWorkspaceData";
import { MarkdownContent } from "@/components/MarkdownRenderer";
import { CollapsibleBody } from "@/components/CollapsibleBody";
import { formatRelativeTime } from "@/components/SessionItem";
import { taskGraphView, type BlockerRow, type PrKey } from "@/lib/taskGraphRows";
import { showActionSheet } from "@/lib/popups";
import { useDictation } from "@/lib/dictation";
import { DICTATE_SEND_SLOP, DictateControls } from "@/components/DictateControls";
import {
  STATUS_CONFIG,
  STATUS_ORDER,
  PRIORITY_CONFIG,
} from "@/components/TaskItem";
import { PriorityMark, TaskStatusMark } from "@/components/marks";
import { EntityPill } from "@/components/EntityPill";
import { appForeground } from "@/hooks/useInboxPriorityView";
import { usePollPriorities } from "@codecast/web/hooks/usePriorityFeeds";
import { useTaskPriority } from "@codecast/web/hooks/useTaskPriority";
import { prioritiesAnywhere } from "@codecast/web/store/priorityOrder";

type TaskStatus = keyof typeof STATUS_CONFIG;
type TaskPriority = keyof typeof PRIORITY_CONFIG;

export default function TaskDetailScreen() {
  const Theme = useTheme();
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const tasks = useInboxStore((s) => s.tasks);
  const updateTask = useInboxStore((s) => s.updateTask);
  const addTaskComment = useInboxStore((s) => s.addTaskComment);
  const listLoading = useFeedLoading("tasks");
  // Fetch the per-task detail (full task + comments + history) and seed it into
  // the store, mirroring web's TaskDetailContent: the task into `tasks`, its
  // thread into `taskComments` (web lib/detailRows), where the optimistic
  // addTaskComment push lands.
  const directData = useSyncTaskDetail(id);

  const task = useMemo(() => {
    return (
      (id ? tasks[id] : undefined) ??
      Object.values(tasks).find((t) => t.short_id === id) ??
      ((directData as TaskItem | null) ?? undefined)
    );
  }, [tasks, id, directData]);

  // The task's thread, read from the store by the row's own id (the route may name it by short id).
  const thread = useTaskComments(task?._id);
  // The priority the task serves (web lib/taskPriorityLink), from the priorities list, read fresh while this screen is open.
  usePollPriorities(useInboxStore(prioritiesAnywhere), appForeground);
  const linkedPriority = useTaskPriority(task);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<RNTextInput>(null);
  const [commentText, setCommentText] = useState("");
  const commentInputRef = useRef<RNTextInput>(null);
  const dictation = useDictation({ value: commentText, onChangeText: setCommentText, inputRef: commentInputRef });
  const [subtaskTitle, setSubtaskTitle] = useState("");
  const [addingSubtask, setAddingSubtask] = useState(false);
  const [showFiles, setShowFiles] = useState(false);

  const parentRow = useMemo(() => {
    const pid = (task as any)?.parent_id;
    return pid ? (tasks[String(pid)] as TaskItem | undefined) : undefined;
  }, [tasks, (task as any)?.parent_id]);
  const subtasks = useMemo(() => {
    if (!task) return [] as TaskItem[];
    return directChildren(Object.values(tasks) as TaskItem[], task._id)
      .filter((t: any) => isActiveTask(t))
      .sort((a: any, b: any) => (a.created_at || 0) - (b.created_at || 0));
  }, [tasks, task?._id]);
  const subtaskProgress = useMemo(() => subtaskProgressOf(subtasks as any[]), [subtasks]);
  // Blockers and links resolve against the one tasks collection; the detail
  // files the rows they name into it (graph_tasks), finished blockers included.
  // The minute tick keeps a time wait's countdown live, as on the web. A
  // checks wait reads its PR's checks from pullRequests, fed per row below.
  const now = useCoarseNow(60_000);
  const pullRequests = useInboxStore((s) => s.pullRequests);
  const graph = useMemo(() => (task ? taskGraphView(task, tasks, now, pullRequests) : null), [tasks, task, now, pullRequests]);
  const addSubtask = useCallback(() => {
    const t = subtaskTitle.trim();
    if (!t || !task) return;
    setSubtaskTitle("");
    // Shared create helper: mints a client_key so the stub altKey-supersedes to
    // the real row (the tasks collection rekeys it), instead of stranding a
    // permanent ghost. Refusals are toasted and the stub removed.
    void createTaskAndAdopt({ title: t, parent: task.short_id });
  }, [subtaskTitle, task]);

  useEffect(() => {
    if (editingTitle) {
      setTimeout(() => titleInputRef.current?.focus(), 50);
    }
  }, [editingTitle]);

  const startEditTitle = useCallback(() => {
    if (!task) return;
    setTitleDraft(task.title);
    setEditingTitle(true);
  }, [task]);

  const commitTitle = useCallback(() => {
    const trimmed = titleDraft.trim();
    if (task && trimmed && trimmed !== task.title) {
      updateTask(task.short_id, { title: trimmed });
    }
    setEditingTitle(false);
  }, [task, titleDraft, updateTask]);

  const status = task ? (STATUS_CONFIG[task.status as TaskStatus] ?? STATUS_CONFIG.open) : STATUS_CONFIG.open;
  const priority = task ? (PRIORITY_CONFIG[task.priority as TaskPriority] ?? PRIORITY_CONFIG.medium) : PRIORITY_CONFIG.medium;

  // Terminal move with open subtasks → three-way close prompt (mobile's
  // equivalent of the web CloseGuardDialog), so mobile can't strand a parent
  // in a "done" state the server refuses.
  const closeWithGuard = useCallback((shortId: string, next: "done" | "dropped") => {
    const open = openSubtasksOf(shortId);
    if (open.length === 0) { updateTask(shortId, { status: next }); return; }
    const verb = next === "done" ? "Close" : "Drop";
    showActionSheet(`${open.length} open subtask${open.length === 1 ? "" : "s"}`, [
      { label: `${verb} subtasks too`, onPress: () => updateTask(shortId, { status: next, subtask_resolution: "cascade" }) },
      { label: `${verb} only this`, onPress: () => updateTask(shortId, { status: next, subtask_resolution: "only_parent" }) },
    ]);
  }, [updateTask]);

  const handleStatusPress = useCallback(() => {
    if (!task) return;
    showActionSheet("Status", STATUS_ORDER.map((next) => ({
      label: STATUS_CONFIG[next].label,
      selected: next === task.status,
      onPress: () => {
        if (next === task.status) return;
        if (next === "done" || next === "dropped") closeWithGuard(task.short_id, next);
        else updateTask(task.short_id, { status: next });
      },
    })));
  }, [task, updateTask, closeWithGuard]);

  const handlePriorityPress = useCallback(() => {
    if (!task) return;
    showActionSheet("Priority", (Object.keys(PRIORITY_CONFIG) as TaskPriority[]).map((p) => ({
      label: PRIORITY_CONFIG[p].label,
      selected: p === task.priority,
      onPress: () => { if (p !== task.priority) updateTask(task.short_id, { priority: p }); },
    })));
  }, [task, updateTask]);

  const handleAddComment = useCallback(() => {
    const text = commentText.trim();
    if (!task || !text) return;
    // Optimistic, local-first: addTaskComment pushes onto the task's thread and
    // dispatches the same server write through the outbox. Clear synchronously.
    addTaskComment(task.short_id, text, "note");
    setCommentText("");
  }, [task, commentText, addTaskComment]);
  // A send mid-dictation waits for the last words, then posts what the box
  // holds (the latest handler, whose closure has them).
  const addCommentRef = useRef(handleAddComment);
  addCommentRef.current = handleAddComment;

  // "Not found" only once both the list and the detail have answered; until
  // then a row we have never cached is genuinely cold.
  const hasSynced = !listLoading && directData !== undefined;

  if (!task) return <ObjectMissing what="Task" id={id ?? undefined} loading={!hasSynced} />;

  const steps = task.steps ?? [];
  const criteria = task.acceptance_criteria ?? [];
  const labels = task.labels ?? [];
  const comments = [...thread].sort(
    (a: any, b: any) => (a.created_at ?? 0) - (b.created_at ?? 0),
  );

  return (
    <>
      <ObjectHeader type="task" shortId={task.short_id} title={task.title} />
      <ScrollView style={styles.container} contentContainerStyle={styles.content}>
        {editingTitle ? (
          <TextInput
            ref={titleInputRef}
            style={styles.titleInput}
            value={titleDraft}
            onChangeText={setTitleDraft}
            onBlur={commitTitle}
            onSubmitEditing={commitTitle}
            multiline
          />
        ) : (
          <TouchableOpacity onPress={startEditTitle} activeOpacity={0.7}>
            <RNText style={styles.title}>{task.title}</RNText>
          </TouchableOpacity>
        )}

        {/* The priority this task serves, as web's task header leads with it: its owner, rank and title; a tap opens it. */}
        {/* The whole 44pt line opens it: the pill alone is one text line tall. */}
        {linkedPriority && (
          <TouchableOpacity
            style={styles.priorityLine}
            onPress={() => router.push(`/priority/${linkedPriority.short_id}` as any)}
            activeOpacity={0.6}
            accessibilityRole="link"
            accessibilityLabel={`Priority${linkedPriority.rank != null ? ` ${linkedPriority.rank}` : ""}: ${linkedPriority.title}`}
            testID="task-priority"
          >
            <EntityPill shortId={linkedPriority.short_id} type="priority" />
          </TouchableOpacity>
        )}

        {/* A task a flow run works: the whole flow, every station one tap away. */}
        {task.workflow_run_id ? <FlowContext runId={task.workflow_run_id} style={{ marginBottom: Spacing.md }} /> : null}

        <RNView style={styles.badgeRow}>
          <TouchableOpacity style={[styles.badge, { borderColor: status.color + "40" }]} onPress={handleStatusPress}>
            <TaskStatusMark status={task.status} size={13} />
            <RNText style={[styles.badgeText, { color: status.color }]}>{status.label}</RNText>
          </TouchableOpacity>

          <TouchableOpacity style={[styles.badge, { borderColor: priority.color + "40" }]} onPress={handlePriorityPress}>
            <PriorityMark priority={task.priority} size={12} />
            <RNText style={[styles.badgeText, { color: priority.color }]}>{priority.label}</RNText>
          </TouchableOpacity>

          {labels.map((l) => (
            <RNView key={l} style={styles.labelChip}>
              <RNText style={styles.labelChipText}>{l}</RNText>
            </RNView>
          ))}
        </RNView>

        {graph?.supersededBy && (
          <TaskLinkRow icon="exchange" label="Superseded by" link={graph.supersededBy} color={Theme.orange} />
        )}

        {/* Render whenever the task HAS a parent, mirroring web — a subtask must
            never appear context-free even if the parent row isn't cached yet
            (deep link / cold start). The press is disabled until it resolves. */}
        {(task as any).parent_id && (
          <TouchableOpacity
            style={styles.parentLink}
            onPress={() => parentRow && router.push(`/task/${parentRow.short_id}` as any)}
            disabled={!parentRow}
            activeOpacity={0.6}
          >
            <FontAwesome name="level-up" size={11} color={Theme.textMuted0} />
            <RNText style={styles.parentLinkLabel}>Subtask of {parentRow?.short_id ?? "…"}</RNText>
            {parentRow && <RNText style={styles.parentLinkTitle} numberOfLines={1}>{parentRow.title}</RNText>}
          </TouchableOpacity>
        )}

        {task.plan && (
          <TouchableOpacity
            style={styles.parentLink}
            onPress={() => router.push(`/plan/${task.plan!.short_id}` as any)}
            activeOpacity={0.6}
          >
            <FontAwesome name="map-o" size={11} color={Theme.textMuted0} />
            <RNText style={styles.parentLinkLabel}>Plan</RNText>
            <RNText style={styles.parentLinkTitle} numberOfLines={1}>{task.plan.title}</RNText>
          </TouchableOpacity>
        )}

        {graph?.foundDuring && <TaskLinkRow icon="search" label="Found during" link={graph.foundDuring} />}

        {task.description && (
          <RNView style={styles.section}>
            <CollapsibleBody fadeColor={Theme.bg} height={180}>
              <MarkdownContent text={task.description} baseStyle={styles.description} />
            </CollapsibleBody>
          </RNView>
        )}

        {graph && graph.blockedBy.length > 0 && (
          <RNView style={styles.section}>
            <RNView style={styles.subtaskHeader}>
              <RNText style={styles.sectionLabel}>Blocked by</RNText>
              {graph.unblocked && (
                <RNText style={[styles.blockerState, { color: Theme.green }]}>unblocked</RNText>
              )}
            </RNView>
            {graph.blockedBy.map((b) => <BlockerRowView key={b.key} row={b} taskStatus={task.status} />)}
          </RNView>
        )}

        {subtasks.length > 0 || addingSubtask ? (
        <RNView style={styles.section}>
          <RNView style={styles.subtaskHeader}>
            <RNText style={styles.sectionLabel}>Subtasks</RNText>
            {subtaskProgress.total > 0 && (
              <RNText style={styles.subtaskProgress}>{subtaskProgress.done}/{subtaskProgress.total}</RNText>
            )}
          </RNView>
          {subtaskProgress.total > 0 && (
            <RNView style={styles.subtaskBarTrack}>
              <RNView style={[styles.subtaskBarFill, { width: `${Math.round((subtaskProgress.done / subtaskProgress.total) * 100)}%` }]} />
            </RNView>
          )}
          {subtasks.map((s: any) => {
            const cfg = STATUS_CONFIG[s.status as TaskStatus] ?? STATUS_CONFIG.open;
            const closed = s.status === "done" || s.status === "dropped";
            return (
              <TouchableOpacity
                key={s._id}
                style={styles.subtaskRow}
                onPress={() => router.push(`/task/${s.short_id}` as any)}
                activeOpacity={0.6}
              >
                <TaskStatusMark status={s.status} size={13} />
                <RNText style={styles.subtaskId}>{s.short_id}</RNText>
                <RNText style={[styles.subtaskTitle, closed && styles.subtaskTitleDone]} numberOfLines={1}>{s.title}</RNText>
              </TouchableOpacity>
            );
          })}
          <RNView style={styles.subtaskInputRow}>
            <FontAwesome name="plus" size={11} color={Theme.textMuted0} />
            <TextInput
              style={styles.subtaskInput}
              value={subtaskTitle}
              onChangeText={setSubtaskTitle}
              placeholder="Add subtask..."
              placeholderTextColor={Theme.textMuted0}
              returnKeyType="done"
              onSubmitEditing={addSubtask}
              onBlur={() => { if (!subtaskTitle.trim()) setAddingSubtask(false); }}
              autoFocus={addingSubtask && subtasks.length === 0}
              blurOnSubmit={false}
            />
          </RNView>
        </RNView>
        ) : (
          <TouchableOpacity style={styles.addSubtaskLink} onPress={() => setAddingSubtask(true)} activeOpacity={0.6}>
            <FontAwesome name="plus" size={11} color={Theme.textMuted0} />
            <RNText style={styles.parentLinkLabel}>Add subtask</RNText>
          </TouchableOpacity>
        )}


        {criteria.length > 0 && (
          <RNView style={styles.section}>
            <RNText style={styles.sectionLabel}>Acceptance Criteria</RNText>
            {criteria.map((c, i) => (
              <RNView key={i} style={styles.criteriaRow}>
                <FontAwesome name="circle-o" size={10} color={Theme.textMuted0} style={{ marginTop: 4 }} />
                <RNText style={styles.criteriaText}>{c}</RNText>
              </RNView>
            ))}
          </RNView>
        )}

        {steps.length > 0 && (
          <RNView style={styles.section}>
            <RNText style={styles.sectionLabel}>Steps</RNText>
            {steps.map((s, i) => (
              <RNView key={i} style={styles.criteriaRow}>
                <FontAwesome
                  name={s.done ? "check-square-o" : "square-o"}
                  size={13}
                  color={s.done ? Theme.green : Theme.textMuted0}
                  style={{ marginTop: 2 }}
                />
                <RNText style={[styles.criteriaText, s.done && styles.stepDone]}>{s.title}</RNText>
              </RNView>
            ))}
          </RNView>
        )}

        {task.execution_status && (
          <RNView style={styles.section}>
            <RNText style={styles.sectionLabel}>Execution</RNText>
            <RNView style={[styles.executionBadge, executionColor(task.execution_status)]}>
              <RNText style={styles.executionText}>{task.execution_status.replace(/_/g, " ")}</RNText>
            </RNView>
            {task.execution_concerns && (
              <RNText style={styles.concernsText}>{task.execution_concerns}</RNText>
            )}
          </RNView>
        )}

        {task.files_changed && task.files_changed.length > 0 && (
          <RNView style={styles.section}>
            <TouchableOpacity style={styles.subtaskHeader} onPress={() => setShowFiles((v) => !v)} activeOpacity={0.6}>
              <RNText style={styles.sectionLabel}>{task.files_changed.length} {task.files_changed.length === 1 ? "file" : "files"} changed</RNText>
              <FontAwesome name={showFiles ? "angle-up" : "angle-down"} size={14} color={Theme.textMuted0} />
            </TouchableOpacity>
            {showFiles && task.files_changed.map((f, i) => (
              <RNText key={i} style={styles.fileText}>{f}</RNText>
            ))}
          </RNView>
        )}

        <RNView style={styles.section}>
          <RNText style={styles.sectionLabel}>Activity</RNText>
          {comments.length > 0 ? (
            comments.map((c: any) => (
              <RNView key={c._id} style={styles.commentRow}>
                <RNView style={styles.commentMeta}>
                  <RNText style={styles.commentAuthor}>{c.author}</RNText>
                  {c.comment_type && c.comment_type !== "note" && (
                    <RNView style={styles.commentTypeBadge}>
                      <RNText style={styles.commentTypeText}>{c.comment_type}</RNText>
                    </RNView>
                  )}
                  {typeof c.created_at === "number" && (
                    <RNText style={styles.commentTime}>{formatRelativeTime(c.created_at)}</RNText>
                  )}
                </RNView>
                <MarkdownContent text={c.text} baseStyle={styles.commentBody} />
              </RNView>
            ))
          ) : (
            <RNText style={styles.commentEmpty}>No comments yet</RNText>
          )}
          <RNView style={styles.commentInputRow}>
            <TextInput
              ref={commentInputRef}
              style={styles.commentInput}
              value={commentText}
              onChangeText={setCommentText}
              onSelectionChange={dictation.onSelectionChange}
              placeholder={dictation.placeholder("Add a comment...")}
              placeholderTextColor={Theme.textMuted0}
              multiline
            />
            <RNView style={styles.commentDictate}>
              {/* Send here is a bare glyph: ✕ and ✓ are bare too. */}
              <DictateControls dictation={dictation} look="bare" />
            </RNView>
            <TouchableOpacity
              style={[styles.commentSend, !commentText.trim() && { opacity: 0.3 }]}
              onPress={() => dictation.send(() => addCommentRef.current())}
              disabled={!commentText.trim()}
              // Beside the dictation controls, send's target starts at its own edge.
              hitSlop={dictation.shown ? DICTATE_SEND_SLOP : 4}
              accessibilityRole="button"
              accessibilityLabel="Send"
              accessibilityState={dictation.sendWaiting ? { busy: true } : undefined}
            >
              {/* A send pressed mid-dictation waits here for the last words. */}
              {dictation.sendWaiting
                ? <ActivityIndicator size="small" color={Theme.accent} />
                : <FontAwesome name="arrow-up" size={14} color={Theme.accent} />}
            </TouchableOpacity>
          </RNView>
        </RNView>

        <RNView style={{ height: 40 }} />
      </ScrollView>
    </>
  );
}

function executionColor(status: string): { backgroundColor: string; borderColor: string } {
  switch (status) {
    case "done":
      return { backgroundColor: Theme.green + "15", borderColor: Theme.green + "40" };
    case "done_with_concerns":
      return { backgroundColor: Theme.orange + "15", borderColor: Theme.orange + "40" };
    case "blocked":
      return { backgroundColor: Theme.red + "15", borderColor: Theme.red + "40" };
    case "needs_context":
      return { backgroundColor: Theme.accent + "15", borderColor: Theme.accent + "40" };
    default:
      return { backgroundColor: Theme.bgHighlight, borderColor: Theme.borderLight };
  }
}

type IconName = React.ComponentProps<typeof FontAwesome>["name"];

const WAIT_ICON: Record<Exclude<BlockerRow["kind"], "task">, IconName> = {
  pr_merged: "code-fork",
  pr_checks_green: "check-circle-o",
  decision: "question-circle-o",
  time: "clock-o",
};

const WAIT_TONE_COLOR = { waiting: "orange", met: "green", failed: "red", dim: "textDim" } as const satisfies Record<WaitTone, keyof typeof Theme>;

/** One Blocked by entry, read-only: a task blocker opens its task (a ref this
 *  viewer cannot read stays plain); a wait shows its condition, its glyph in
 *  the tone the task page explains it with (`waitTone` untilClosed), and the
 *  shared word for its state, red when it fails and dim otherwise, as on the web. */
function BlockerRowView({ row, taskStatus }: { row: BlockerRow; taskStatus: string }) {
  const Theme = useTheme();
  const router = useRouter();
  if (row.kind === "task") {
    const cfg = STATUS_CONFIG[row.status as TaskStatus];
    const state = cfg?.label ?? row.stateLabel;
    return (
      <TouchableOpacity
        style={styles.subtaskRow}
        onPress={() => router.push(`/task/${row.ref}` as any)}
        disabled={!!row.stateLabel}
        activeOpacity={0.6}
      >
        {cfg ? <TaskStatusMark status={row.status} size={13} /> : <FontAwesome name="question-circle-o" size={12} color={Theme.textMuted0} />}
        <RNText style={styles.subtaskId}>{row.ref}</RNText>
        <RNText style={[styles.subtaskTitle, row.cleared && styles.subtaskTitleDone]} numberOfLines={1}>{row.title ?? ""}</RNText>
        <RNText style={[styles.blockerState, { color: cfg?.color ?? Theme.textMuted0 }]}>{state}</RNText>
      </TouchableOpacity>
    );
  }
  return (
    <RNView style={styles.subtaskRow}>
      {row.pr && <PrFeeder pr={row.pr} />}
      <FontAwesome name={WAIT_ICON[row.kind] ?? "hourglass-o"} size={12} color={Theme[WAIT_TONE_COLOR[waitTone(row.state, taskStatus, { untilClosed: true })]]} />
      <RNText style={[styles.subtaskTitle, row.cleared && styles.subtaskTitleDone]} numberOfLines={1}>{row.label}</RNText>
      {row.word ? <RNText style={[styles.blockerState, { color: row.failing ? Theme.red : Theme.textDim }]} numberOfLines={1}>{row.word}</RNText> : null}
    </RNView>
  );
}

/** Feeds the PR a checks wait reads into pullRequests (the web's useRepoObject),
 *  so the row can say its checks are failing. */
function PrFeeder({ pr }: { pr: PrKey }) {
  useRepoObject("pr", `${pr.repository}#${pr.number}`, pr);
  return null;
}

/** A link that does not block (found during, superseded by), opening its task. */
function TaskLinkRow({ icon, label, link, color }: { icon: IconName; label: string; link: { ref: string; title?: string }; color?: string }) {
  const Theme = useTheme();
  const router = useRouter();
  return (
    <TouchableOpacity style={styles.parentLink} onPress={() => router.push(`/task/${link.ref}` as any)} activeOpacity={0.6}>
      <FontAwesome name={icon} size={11} color={color ?? Theme.textMuted0} />
      <RNText style={[styles.parentLinkLabel, color ? { color } : null]}>{label} {link.ref}</RNText>
      {link.title ? <RNText style={styles.parentLinkTitle} numberOfLines={1}>{link.title}</RNText> : null}
    </TouchableOpacity>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  content: { padding: Spacing.lg },
  title: {
    fontSize: 20,
    fontWeight: "700",
    color: Theme.text,
    lineHeight: 26,
    marginBottom: Spacing.md,
  },
  addSubtaskLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
    marginBottom: Spacing.lg,
  },
  titleInput: {
    fontSize: 20,
    fontWeight: "700",
    color: Theme.text,
    lineHeight: 26,
    marginBottom: Spacing.md,
    backgroundColor: Theme.bgAlt,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: Theme.accent + "60",
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  priorityLine: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    marginBottom: Spacing.xs,
  },
  badgeRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    marginBottom: Spacing.lg,
  },
  badge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
  },
  badgeText: {
    fontSize: 12,
    fontWeight: "600",
  },
  section: {
    marginBottom: Spacing.lg,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: "600",
    color: Theme.textMuted0,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: 8,
  },
  description: {
    fontSize: 14,
    color: Theme.text,
    lineHeight: 20,
  },
  parentLink: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingVertical: 6,
    marginBottom: 4,
  },
  parentLinkLabel: {
    fontSize: 12,
    color: Theme.textMuted0,
  },
  parentLinkTitle: {
    fontSize: 12,
    color: Theme.textMuted,
    flex: 1,
  },
  subtaskHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  subtaskProgress: {
    fontSize: 12,
    color: Theme.textMuted,
    fontFamily: Mono.regular,
  },
  subtaskBarTrack: {
    height: 3,
    borderRadius: 2,
    backgroundColor: Theme.borderLight,
    overflow: "hidden",
    marginTop: 6,
    marginBottom: 4,
  },
  subtaskBarFill: {
    height: 3,
    borderRadius: 2,
    backgroundColor: Theme.green,
  },
  subtaskRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 7,
  },
  subtaskId: {
    fontSize: 11,
    color: Theme.textMuted0,
    fontFamily: Mono.regular,
  },
  subtaskTitle: {
    fontSize: 13,
    color: Theme.text,
    flex: 1,
  },
  subtaskTitleDone: {
    color: Theme.textMuted0,
    textDecorationLine: "line-through",
  },
  blockerState: {
    fontSize: 11,
    fontFamily: Mono.regular,
    maxWidth: "45%",
  },
  subtaskInputRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingVertical: 7,
  },
  subtaskInput: {
    flex: 1,
    fontSize: 13,
    color: Theme.text,
    padding: 0,
  },
  labelChip: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 4,
    backgroundColor: Theme.bgHighlight,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  labelChipText: {
    fontSize: 12,
    fontWeight: "500",
    color: Theme.textMuted,
  },
  criteriaRow: {
    flexDirection: "row",
    gap: 8,
    marginBottom: 6,
  },
  criteriaText: {
    fontSize: 14,
    color: Theme.text,
    lineHeight: 20,
    flex: 1,
  },
  stepDone: {
    textDecorationLine: "line-through",
    color: Theme.textMuted,
  },
  executionBadge: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 6,
    borderWidth: 1,
    alignSelf: "flex-start",
    marginBottom: 6,
  },
  executionText: {
    fontSize: 12,
    fontWeight: "600",
    color: Theme.text,
    textTransform: "capitalize",
  },
  concernsText: {
    fontSize: 13,
    color: Theme.orange,
    lineHeight: 18,
  },
  fileText: {
    fontSize: 12,
    fontFamily: "JetBrainsMono",
    color: Theme.textMuted,
    lineHeight: 20,
  },
  commentRow: {
    marginBottom: 14,
  },
  commentMeta: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    marginBottom: 4,
  },
  commentAuthor: {
    fontSize: 13,
    fontWeight: "600",
    color: Theme.text,
  },
  commentTypeBadge: {
    paddingHorizontal: 6,
    paddingVertical: 1,
    borderRadius: 4,
    backgroundColor: Theme.bgHighlight,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  commentTypeText: {
    fontSize: 10,
    fontWeight: "600",
    color: Theme.textMuted,
    textTransform: "lowercase",
  },
  commentTime: {
    fontSize: 11,
    color: Theme.textMuted0,
  },
  commentBody: {
    fontSize: 14,
    color: Theme.text,
    lineHeight: 20,
  },
  commentEmpty: {
    fontSize: 13,
    color: Theme.textMuted0,
    marginBottom: 12,
  },
  commentInputRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 8,
    marginTop: 4,
  },
  commentInput: {
    flex: 1,
    backgroundColor: Theme.bgAlt,
    borderRadius: 10,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    fontSize: 14,
    color: Theme.text,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    minHeight: 40,
    maxHeight: 100,
  },
  // As tall as the box's last line, so the arrow sits level with the mic; as
  // wide as a spinner, so a waiting send does not shift the row.
  commentSend: {
    width: 36,
    height: 40,
    justifyContent: "center",
    alignItems: "center",
  },
  // Beside the box's last line, like send.
  commentDictate: {
    height: 40,
    justifyContent: "center",
  },
}));
