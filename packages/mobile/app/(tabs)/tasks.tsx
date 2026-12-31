import { ScreenHeader } from "@/components/nav/ScreenHeader";
import {
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef } from "react";
import {
  StyleSheet,
  FlatList,
  ScrollView,
  RefreshControl,
  TouchableOpacity,
  View as RNView,
  Modal,
  Platform,
  ActivityIndicator,
} from 'react-native';
import { KeyboardAvoidingView } from '@/components/KeyboardAvoidingView';
import { Text as RNText, TextInput } from '@/components/Themed';
import { useLocalSearchParams, useNavigation, useRouter } from "expo-router";
import { linkArrival } from "@/lib/linkArrival";
import FontAwesome from "@expo/vector-icons/FontAwesome";
import { Theme, Spacing, themedStyles, useAppearanceKey, useTheme } from "@/constants/Theme";
import { useInboxStore, type TaskItem, type PlanItem, type DocItem } from "@codecast/web/store/inboxStore";
import { createTaskAndAdopt } from "@codecast/web/lib/taskActions";
import { buildTaskTree, isOnHumanBoard, taskFamilyIndex } from "@codecast/shared/tasks";
import { filterDocsByShelf, compareDocsDefault, DOC_SHELF_FILTER_LABELS, type DocShelfFilter } from "@codecast/shared/docs";
import { useActiveWorkspaceKey, useWorkspaceCollection } from "@codecast/web/hooks/useWorkspaceCollection";
import { filterToWorkspace } from "@codecast/web/lib/workspaceScope";
import { useFeedLoading } from "@/hooks/useSyncWorkspaceData";
import { useActiveTeam, useSwitchActiveTeam } from "@/hooks/useWorkspaceArgs";
import { useOrgRoles } from "@codecast/web/hooks/useOrgRoles";
import { resolveAssigneeInfo } from "@codecast/web/lib/liveEntities";
import { sameAssigneeInfo } from "@codecast/shared/contracts/orgAssignee";
import { TaskItemRow, STATUS_CONFIG, PRIORITY_CONFIG, PRIORITY_ORDER, showTaskActions } from "@/components/TaskItem";
import { PlanItemRow, PLAN_STATUS_CONFIG, PLAN_STATUS_ORDER } from "@/components/PlanItem";
import { DocItemRow } from "@/components/DocItem";
import { PlanStatusMark, PriorityMark, ROW_MARK, TaskStatusMark } from "@/components/marks";
import { showActionSheet } from "@/lib/popups";
import { RoutineList } from "@/components/hosted/Routines";
import { TrackerMark } from "@/components/tasks/TrackerMark";
import { useTrackerMenu } from "@/hooks/useTrackerMenu";
import { useTrackerPick } from "@/hooks/useTrackerPick";
import { tasksForTracker } from "@codecast/web/lib/taskTracker";
import { rowsOnScreen, trackerGroupKey, trackerGroupOrder, trackerName } from "@/lib/taskTrackerView";

const ICON_EMOJI: Record<string, string> = {
  rocket: "🚀", flame: "🔥", zap: "⚡", star: "⭐", diamond: "💎", crown: "👑",
  shield: "🛡️", sword: "⚔️", anchor: "⚓", compass: "🧭", mountain: "⛰️", tree: "🌲",
  sun: "☀️", moon: "🌙", cloud: "☁️", bolt: "🔩", atom: "⚛️", dna: "🧬",
};

type Segment = "tasks" | "plans" | "docs" | "routines";
const SEGMENT_LABELS: Record<Segment, string> = { tasks: "Tasks", plans: "Plans", docs: "Docs", routines: "Triggers" };
const SEGMENTS = Object.keys(SEGMENT_LABELS) as Segment[];
type SourceFilter = "" | "human" | "bot";
type TaskStatus = "backlog" | "open" | "in_progress" | "in_review" | "done" | "dropped";
type GroupBy = "status" | "tracker" | "assignee" | "priority" | "plan";
type SortBy = "priority" | "updated" | "created";

const ACTIVE_STATUSES: TaskStatus[] = ["open", "in_progress", "in_review"];
const TERMINAL_STATUSES: TaskStatus[] = ["done", "dropped"];
const NONE_HELD_BACK: TaskStatus[] = [];
const sheetTrackerMark = (id: string) => <TrackerMark id={id} size={18} silent />;

const GROUP_BY_OPTIONS: { key: GroupBy; label: string; icon: React.ComponentProps<typeof FontAwesome>["name"] }[] = [
  { key: "status", label: "Status", icon: "circle-o" },
  { key: "tracker", label: "Tracker", icon: "plug" },
  { key: "assignee", label: "Assignee", icon: "user" },
  { key: "priority", label: "Priority", icon: "arrow-up" },
  { key: "plan", label: "Plan", icon: "map-o" },
];

const SOURCE_OPTIONS: { key: SourceFilter; label: string }[] = [
  { key: "", label: "Everything" },
  { key: "human", label: "Human" },
  { key: "bot", label: "Bot" },
];

const DOC_SHELF_OPTIONS = (Object.keys(DOC_SHELF_FILTER_LABELS) as DocShelfFilter[])
  .map((key) => ({ key, label: DOC_SHELF_FILTER_LABELS[key] }));

const FILTER_STATUSES: TaskStatus[] = ["open", "in_progress", "in_review", "backlog", "done", "dropped"];
const FILTER_PRIORITIES = ["urgent", "high", "medium", "low"] as const;

const SORT_OPTIONS: { key: SortBy; label: string }[] = [
  { key: "priority", label: "Priority" },
  { key: "updated", label: "Recently Updated" },
  { key: "created", label: "Recently Created" },
];

function CreateTaskModal({
  visible,
  onClose,
  onCreate,
}: {
  visible: boolean;
  onClose: () => void;
  onCreate: (title: string, priority: string, description?: string) => void;
}) {
  const Theme = useTheme();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState("medium");

  const handleSubmit = () => {
    const trimmed = title.trim();
    if (!trimmed) return;
    onCreate(trimmed, priority, description.trim() || undefined);
    setTitle("");
    setDescription("");
    setPriority("medium");
    onClose();
  };

  const priorities = (["urgent", "high", "medium", "low"] as const).map((key) => ({
    key,
    label: PRIORITY_CONFIG[key].label,
    color: PRIORITY_CONFIG[key].color,
  }));

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <KeyboardAvoidingView style={modalStyles.container} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <RNView style={modalStyles.header}>
          <RNText style={modalStyles.title}>New Task</RNText>
          <TouchableOpacity onPress={onClose} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }} accessibilityLabel="Close">
            <FontAwesome name="times" size={20} color={Theme.textMuted} />
          </TouchableOpacity>
        </RNView>

        <ScrollView style={modalStyles.body} keyboardShouldPersistTaps="handled">
          <RNText style={modalStyles.label}>Title</RNText>
          <TextInput
            style={modalStyles.input}
            value={title}
            onChangeText={setTitle}
            placeholder="What needs to be done?"
            placeholderTextColor={Theme.textMuted0}
            autoFocus
            autoCorrect={false}
            returnKeyType="next"
          />

          <RNText style={modalStyles.label}>Description</RNText>
          <TextInput
            style={[modalStyles.input, { minHeight: 80, textAlignVertical: "top" }]}
            value={description}
            onChangeText={setDescription}
            placeholder="Add details..."
            placeholderTextColor={Theme.textMuted0}
            multiline
            autoCorrect={false}
          />

          <RNText style={modalStyles.label}>Priority</RNText>
          <RNView style={modalStyles.priorityRow}>
            {priorities.map((p) => (
              <TouchableOpacity
                key={p.key}
                style={[
                  modalStyles.priorityBtn,
                  priority === p.key && { borderColor: p.color, backgroundColor: p.color + "18" },
                ]}
                onPress={() => setPriority(p.key)}
                activeOpacity={0.7}
              >
                <RNText
                  style={[
                    modalStyles.priorityBtnText,
                    priority === p.key && { color: p.color },
                  ]}
                >
                  {p.label}
                </RNText>
              </TouchableOpacity>
            ))}
          </RNView>
        </ScrollView>

        <RNView style={modalStyles.footer}>
          <TouchableOpacity style={modalStyles.cancelBtn} onPress={onClose} activeOpacity={0.7}>
            <RNText style={modalStyles.cancelBtnText}>Cancel</RNText>
          </TouchableOpacity>
          <TouchableOpacity
            style={[modalStyles.submitBtn, !title.trim() && { opacity: 0.4 }]}
            onPress={handleSubmit}
            disabled={!title.trim()}
            activeOpacity={0.7}
          >
            <RNText style={modalStyles.submitBtnText}>Create</RNText>
          </TouchableOpacity>
        </RNView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

type TaskListItem =
  | { kind: "header"; key: string; icon: React.ComponentProps<typeof FontAwesome>["name"]; mark?: React.ReactNode; color: string; label: string; count: number }
  | { kind: "task"; key: string; task: TaskItem }
  | { kind: "doneToggle"; key: string };

const taskItemKey = (item: TaskListItem) => item.key;
const docItemKey = (item: DocItem) => item._id;

export default function TasksScreen() {
  const Theme = useTheme();
  const appearance = useAppearanceKey();
  // A link can name the segment (`?segment=routines`, lib/linkRoutes): it sets
  // the starting segment, and again when a new link arrives while the tab is
  // mounted. Tapping a segment afterwards is the person's own choice, and
  // drops the link's name from the address so the same link works again.
  const linkParams = useLocalSearchParams<{ segment?: string; assignee?: string }>();
  const linked = linkParams.segment;
  const linkedSegment = SEGMENTS.find((s) => s === linked) ?? null;
  const [segment, setSegment] = useState<Segment>(linkedSegment ?? "tasks");
  const [appliedLink, setAppliedLink] = useState(linkedSegment);
  if (linkedSegment !== appliedLink) {
    setAppliedLink(linkedSegment);
    if (linkedSegment) setSegment(linkedSegment);
  }
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("");
  const [docShelf, setDocShelf] = useState<DocShelfFilter>("");
  const [refreshing, setRefreshing] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [groupBy, setGroupBy] = useState<GroupBy>("status");
  const [sortBy, setSortBy] = useState<SortBy>("priority");
  const [statusFilter, setStatusFilter] = useState<TaskStatus | "">("");
  const [priorityFilter, setPriorityFilter] = useState<string>("");
  const [assigneeFilter, setAssigneeFilter] = useState<string>(linkParams.assignee ?? "");
  // The Tracker filter (lib/taskTrackerView): the picked trackers, and the one place a single tracker is narrowed to.
  const [trackerPick, setTrackerPick] = useTrackerPick(useActiveWorkspaceKey());
  // A person's page links here with their user id (`?assignee=`): it opens the
  // task list filtered to them, again whenever a new person's link arrives.
  // The link is an arrival, not a standing filter (lib/linkArrival): once
  // applied it leaves the address, so the same person's link applies again
  // after the chip was cleared or another segment was chosen.
  const linkedAssignee = linkParams.assignee ?? null;
  const [seenAssignee, setSeenAssignee] = useState(linkedAssignee);
  const arrival = linkArrival(linkedAssignee, seenAssignee);
  if (arrival.seen !== seenAssignee) {
    setSeenAssignee(arrival.seen);
    if (arrival.apply) { setSegment("tasks"); setAssigneeFilter(arrival.apply); }
  }
  const navigation = useNavigation();
  useEffect(() => {
    if (arrival.consume) navigation.setParams({ assignee: undefined } as never);
  }, [arrival.consume, navigation]);
  // Search folds behind its header icon; it stays open while it holds text.
  const [searchOpen, setSearchOpen] = useState(false);
  const router = useRouter();

  const { teamId, activeTeam, validTeams } = useActiveTeam();
  const switchTeam = useSwitchActiveTeam();

  const showWorkspacePicker = useCallback(() => {
    showActionSheet("Switch Workspace", [
      { label: "Personal", selected: !teamId, onPress: () => switchTeam(null) },
      ...validTeams.map((t) => ({
        label: `${ICON_EMOJI[t.icon || ""] || ""} ${t.name}`.trim(),
        selected: String(t._id) === String(teamId),
        onPress: () => switchTeam(t._id),
      })),
    ]);
  }, [validTeams, switchTeam, teamId]);

  // Fed app-wide (useSyncWorkspaceData); this tab only reads the store.
  const tasksReady = !useFeedLoading("tasks");
  const plansReady = !useFeedLoading("plans");
  const docsReady = !useFeedLoading("docs");

  const tasks = useInboxStore((s) => s.tasks);
  const plans = useInboxStore((s) => s.plans);
  const updateTask = useInboxStore((s) => s.updateTask);

  // Strict workspace boundary at read time: the store caches rows from every
  // workspace (sync never prunes on team switch), so each list re-asserts the
  // active workspace — team view shows only that team's rows, personal shows
  // only teamless rows. Same rule as web (lib/workspaceScope).
  // A role can hold a task (org-roles-run-work.md R5). The server leaves a
  // role's `assignee_info` empty (reading a role row from the list query would
  // re-ship the list on every message its sessions sync), so the phone derives
  // it from the org tree the same way the web board does; without this a role
  // held task groups and filters as "Unassigned". The roles are fed app-wide
  // (useSyncWorkspaceData), so they are in the store before this tab opens.
  const { roles: orgRoles } = useOrgRoles();
  const tasksList = useMemo(() => filterToWorkspace(Object.values(tasks), teamId)
    .map((t) => {
      const info = resolveAssigneeInfo(t.assignee, t.assignee_info, null, null, orgRoles);
      return sameAssigneeInfo(info, t.assignee_info) ? t : ({ ...t, assignee_info: info } as TaskItem);
    }), [tasks, teamId, orgRoles]);
  const plansList = useMemo(() => filterToWorkspace(Object.values(plans), teamId), [plans, teamId]);
  // Docs go through the workspace key and the registry's listed rule (archived
  // docs stay held but leave lists), the same read the web docs page makes.
  const docsList = useWorkspaceCollection<DocItem>("docs");

  // "human" = the human's board (isOnHumanBoard, shared with web): human or
  // meeting origin, promoted (cast task create --human, triage accept), or
  // assigned to a person. "bot" = machine-created tasks that stay internal to
  // agent work. Plans have no promoted/assignee field or meeting source, so
  // for them this degrades to a plain source split.
  const onBoard = isOnHumanBoard;
  // Ephemeral bookkeeping (task-graph.md TG9) stays out of every view but "bot".
  const applySourceFilter = useCallback(<T extends { source?: string; promoted?: boolean; assignee?: string | null; ephemeral?: boolean | null }>(list: T[]): T[] => {
    if (sourceFilter === "human") return list.filter(onBoard);
    if (sourceFilter === "bot") return list.filter((i) => !onBoard(i));
    return list.filter((i) => !i.ephemeral);
  }, [sourceFilter]);

  const beforeTracker = useMemo(() => {
    let list = applySourceFilter(tasksList);
    if (statusFilter) list = list.filter((t) => t.status === statusFilter);
    if (priorityFilter) list = list.filter((t) => t.priority === priorityFilter);
    if (assigneeFilter) {
      if (assigneeFilter === "_unassigned") list = list.filter((t) => !t.assignee);
      else list = list.filter((t) => t.assignee === assigneeFilter || t.assignee_info?.name === assigneeFilter);
    }
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.short_id.toLowerCase().includes(q) ||
          t.description?.toLowerCase().includes(q) ||
          t.labels?.some((l) => l.toLowerCase().includes(q)),
      );
    }
    return list;
  }, [tasksList, searchQuery, applySourceFilter, statusFilter, priorityFilter, assigneeFilter]);
  const filteredTasks = useMemo(() => tasksForTracker(beforeTracker, trackerPick.filter, trackerPick.scope), [beforeTracker, trackerPick]);
  // Completed rows wait behind their own toggle in the status list: hidden ones neither count nor make it a mixed list.
  const heldBack = groupBy === "status" && !showDone ? TERMINAL_STATUSES : NONE_HELD_BACK;
  const countedTasks = useMemo(() => rowsOnScreen(beforeTracker, heldBack), [beforeTracker, heldBack]);
  const shownTasks = useMemo(() => rowsOnScreen(filteredTasks, heldBack), [filteredTasks, heldBack]);
  const tracker = useTrackerMenu({
    rows: tasksList, counted: countedTasks, shown: shownTasks, pick: trackerPick, setPick: setTrackerPick, grouped: groupBy === "tracker",
    markOf: sheetTrackerMark,
  });

  // Sort, then nest: buildTaskTree reorders so each subtask follows its parent
  // while the sort order holds within every level. Every group runs through
  // here, so this one call nests them all. Same helper as web — one rule for
  // what nests under what. It only reorders: a subtask whose parent was
  // filtered out is promoted to the top level, never dropped.
  const sortTasks = useCallback((list: TaskItem[]) => {
    const sorted = [...list].sort((a, b) => {
      if (sortBy === "priority") return (PRIORITY_ORDER[a.priority] ?? 3) - (PRIORITY_ORDER[b.priority] ?? 3) || b.updated_at - a.updated_at;
      if (sortBy === "created") return b.created_at - a.created_at;
      return b.updated_at - a.updated_at;
    });
    return buildTaskTree(sorted).map((r) => r.task);
  }, [sortBy]);

  const groupedTasks = useMemo(() => {
    const groups: Record<string, TaskItem[]> = {};
    for (const t of filteredTasks) {
      let key: string;
      if (groupBy === "assignee") key = t.assignee_info?.name || "Unassigned";
      else if (groupBy === "priority") key = t.priority || "none";
      else if (groupBy === "plan") key = t.plan?.title || "No Plan";
      else if (groupBy === "tracker") key = trackerGroupKey(t);
      else key = t.status;
      if (!groups[key]) groups[key] = [];
      groups[key].push(t);
    }
    for (const key of Object.keys(groups)) {
      groups[key] = sortTasks(groups[key]);
    }
    return groups;
  }, [filteredTasks, groupBy, sortTasks]);

  // View-scope pass, one tree walk per group: indent per row (nesting stays
  // inside each group, so a parent under one header never adopts a child filed
  // under another) plus the on-screen descendant count from the same rows.
  const viewNesting = useMemo(() => {
    const byId = new Map<string, { indent: number; depth: number; visibleDescendants: number }>();
    for (const rows of Object.values(groupedTasks)) {
      for (const row of buildTaskTree(rows)) {
        byId.set(row.task._id, { indent: row.indent, depth: row.depth, visibleDescendants: row.descendantCount });
      }
    }
    return byId;
  }, [groupedTasks]);

  // Workspace-scope pass (same shared helper and predicate as web, so the two
  // surfaces can never disagree): TRUE deep subtask counts and direct-children
  // progress over the whole live set, not what survived this view's filters.
  const familyIndex = useMemo(() => taskFamilyIndex(tasksList), [tasksList]);

  const uniqueAssignees = useMemo(() => {
    const names = new Set<string>();
    for (const t of tasksList) {
      if (t.assignee_info?.name) names.add(t.assignee_info.name);
    }
    return Array.from(names).sort();
  }, [tasksList]);

  // Every filter and view option sits behind the one Filter button: a sheet
  // naming each setting with its current value, each opening its own picker.
  // Tracker is offered while the workspace uses one (or the list is already grouped by it).
  const groupOptions = useMemo(() => GROUP_BY_OPTIONS.filter((o) => o.key !== "tracker" || tracker.offered || groupBy === "tracker"), [tracker.offered, groupBy]);
  const pickGroupBy = useCallback(() => showActionSheet("Group By", groupOptions.map((o) => ({
    label: o.label, selected: o.key === groupBy, onPress: () => setGroupBy(o.key),
  }))), [groupBy, groupOptions]);

  const pickSort = useCallback(() => showActionSheet("Sort By", SORT_OPTIONS.map((o) => ({
    label: o.label, selected: o.key === sortBy, onPress: () => setSortBy(o.key),
  }))), [sortBy]);

  const pickSource = useCallback(() => showActionSheet("Show", SOURCE_OPTIONS.map((o) => ({
    label: o.label, selected: o.key === sourceFilter, onPress: () => setSourceFilter(o.key),
  }))), [sourceFilter]);

  const pickDocShelf = useCallback(() => showActionSheet("Show", DOC_SHELF_OPTIONS.map((o) => ({
    label: o.label, selected: o.key === docShelf, onPress: () => setDocShelf(o.key),
  }))), [docShelf]);

  const pickStatus = useCallback(() => showActionSheet("Filter by Status", [
    { label: "All Statuses", selected: !statusFilter, onPress: () => setStatusFilter("") },
    ...FILTER_STATUSES.map((st) => ({ label: STATUS_CONFIG[st].label, selected: st === statusFilter, onPress: () => setStatusFilter(st) })),
  ]), [statusFilter]);

  const pickPriority = useCallback(() => showActionSheet("Filter by Priority", [
    { label: "All Priorities", selected: !priorityFilter, onPress: () => setPriorityFilter("") },
    ...FILTER_PRIORITIES.map((pr) => ({ label: PRIORITY_CONFIG[pr].label, selected: pr === priorityFilter, onPress: () => setPriorityFilter(pr) })),
  ]), [priorityFilter]);

  const pickAssignee = useCallback(() => showActionSheet("Filter by Assignee", [
    { label: "All Assignees", selected: !assigneeFilter, onPress: () => setAssigneeFilter("") },
    { label: "Unassigned", selected: assigneeFilter === "_unassigned", onPress: () => setAssigneeFilter("_unassigned") },
    ...uniqueAssignees.map((name) => ({ label: name, selected: name === assigneeFilter, onPress: () => setAssigneeFilter(name) })),
  ]), [assigneeFilter, uniqueAssignees]);

  // The active filters, one entry each: the chips under the header and the
  // count on the Filter button both read this list. Status, priority and
  // assignee only narrow the task list.
  const activeFilters = useMemo(() => {
    const list: { key: string; label: string; clear: () => void }[] = [];
    if (segment === "docs") {
      if (docShelf) list.push({ key: "source", label: DOC_SHELF_FILTER_LABELS[docShelf], clear: () => setDocShelf("") });
      return list;
    }
    if (sourceFilter) list.push({ key: "source", label: sourceFilter === "human" ? "Human" : "Bot", clear: () => setSourceFilter("") });
    if (segment !== "tasks") return list;
    if (statusFilter) list.push({ key: "status", label: STATUS_CONFIG[statusFilter]?.label, clear: () => setStatusFilter("") });
    if (priorityFilter) list.push({ key: "priority", label: PRIORITY_CONFIG[priorityFilter as keyof typeof PRIORITY_CONFIG]?.label, clear: () => setPriorityFilter("") });
    if (assigneeFilter) {
      // A linked filter holds a user id; the chip names the person.
      const named = assigneeFilter === "_unassigned" ? "Unassigned" : tasksList.find((t) => t.assignee === assigneeFilter)?.assignee_info?.name ?? assigneeFilter;
      list.push({ key: "assignee", label: named, clear: () => setAssigneeFilter("") });
    }
    if (tracker.chip) list.push({ key: "tracker", label: tracker.chip, clear: () => setTrackerPick({ filter: "", scope: "" }) });
    return list;
  }, [segment, sourceFilter, docShelf, statusFilter, priorityFilter, assigneeFilter, tasksList, tracker.chip]);

  const openFilterMenu = useCallback(() => {
    const valueOf = <T,>(opts: { key: T; label: string }[], key: T) => opts.find((o) => o.key === key)?.label ?? "";
    showActionSheet(segment === "tasks" ? "Filter & Sort" : "Filter", [
      segment === "docs"
        ? { label: `Show: ${DOC_SHELF_FILTER_LABELS[docShelf]}`, onPress: pickDocShelf }
        : { label: `Show: ${valueOf(SOURCE_OPTIONS, sourceFilter)}`, onPress: pickSource },
      ...(segment === "tasks" ? [
        { label: `Status: ${statusFilter ? STATUS_CONFIG[statusFilter].label : "All"}`, onPress: pickStatus },
        { label: `Priority: ${priorityFilter ? PRIORITY_CONFIG[priorityFilter as keyof typeof PRIORITY_CONFIG].label : "All"}`, onPress: pickPriority },
        { label: `Assignee: ${assigneeFilter ? (assigneeFilter === "_unassigned" ? "Unassigned" : assigneeFilter) : "All"}`, onPress: pickAssignee },
        ...(tracker.offered ? [{ label: `Tracker: ${tracker.chip || "All"}`, onPress: tracker.openTrackers }] : []),
        ...(tracker.scopeNoun ? [{ label: `${tracker.scopeNoun}: ${tracker.scopeLabel}`, onPress: tracker.openScope }] : []),
        { label: `Group by: ${valueOf(groupOptions, groupBy)}`, onPress: pickGroupBy },
        { label: `Sort by: ${valueOf(SORT_OPTIONS, sortBy)}`, onPress: pickSort },
      ] : []),
      ...(activeFilters.length > 0 ? [{ label: "Clear filters", destructive: true, onPress: () => activeFilters.forEach((f) => f.clear()) }] : []),
    ]);
  }, [segment, sourceFilter, docShelf, statusFilter, priorityFilter, assigneeFilter, groupBy, sortBy, activeFilters, groupOptions, tracker.offered, tracker.chip, tracker.scopeNoun, tracker.scopeLabel, tracker.openTrackers, tracker.openScope, pickSource, pickDocShelf, pickStatus, pickPriority, pickAssignee, pickGroupBy, pickSort]);

  const filteredPlans = useMemo(() => applySourceFilter(plansList), [plansList, applySourceFilter]);

  const groupedPlans = useMemo(() => {
    const groups: Record<string, PlanItem[]> = {};
    for (const p of filteredPlans) {
      if (!groups[p.status]) groups[p.status] = [];
      groups[p.status].push(p);
    }
    for (const key of Object.keys(groups)) {
      groups[key].sort((a, b) => b.updated_at - a.updated_at);
    }
    return groups;
  }, [filteredPlans]);

  // The web docs page's default view: one flat list, starred first, then
  // most recently updated.
  const filteredDocs = useMemo(() => {
    let list = filterDocsByShelf(docsList, docShelf);
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (d) =>
          d.title?.toLowerCase().includes(q) ||
          d.doc_type?.toLowerCase().includes(q) ||
          d.labels?.some((l: string) => l.toLowerCase().includes(q)),
      );
    }
    return [...list].sort(compareDocsDefault);
  }, [docsList, searchQuery, docShelf]);

  const activeTaskCount = useMemo(
    () => filteredTasks.filter((t) => ACTIVE_STATUSES.includes(t.status as TaskStatus)).length,
    [filteredTasks],
  );

  const activePlanCount = useMemo(
    () => filteredPlans.filter((p) => p.status === "active" || p.status === "draft").length,
    [filteredPlans],
  );

  const docCount = useMemo(() => filteredDocs.length, [filteredDocs]);

  const onRefresh = useCallback(() => {
    setRefreshing(true);
    setTimeout(() => setRefreshing(false), 1000);
  }, []);

  const handleCreateTask = useCallback(
    (title: string, priority: string, description?: string) => {
      // Stamp the active workspace so the task lives where it was created.
      // createTaskAndAdopt paints the row now and drops it again if the server
      // refuses, so a refusal can't leave a ghost row behind.
      void createTaskAndAdopt({
        title,
        priority,
        description,
        status: "open",
        ...(teamId ? { workspace: "team", team_id: teamId } : { workspace: "personal" }),
      });
    },
    [teamId],
  );

  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleSearchChange = useCallback((text: string) => {
    setSearchInput(text);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => setSearchQuery(text.trim()), 200);
  }, []);

  const taskGroupOrder = useMemo(() => {
    if (groupBy === "status") return [...ACTIVE_STATUSES, "backlog"];
    if (groupBy === "priority") return ["urgent", "high", "medium", "low", "none"];
    if (groupBy === "tracker") return trackerGroupOrder(Object.keys(groupedTasks));
    return Object.keys(groupedTasks).sort((a, b) => {
      if (a === "Unassigned" || a === "No Plan") return 1;
      if (b === "Unassigned" || b === "No Plan") return -1;
      return a.localeCompare(b);
    });
  }, [groupBy, groupedTasks]);

  // One group's heading and rows as list items: the Tasks segment can hold
  // over a thousand tasks, so it renders through a virtualized list that
  // mounts only what is near the screen.
  const taskGroupItems = useCallback(
    (groupKey: string): TaskListItem[] => {
      const items = groupedTasks[groupKey];
      if (!items?.length) return [];
      let icon: React.ComponentProps<typeof FontAwesome>["name"] = "circle-o";
      let color = Theme.textMuted0;
      let label = groupKey;
      let mark: React.ReactNode = undefined;
      if (groupBy === "status") {
        const cfg = STATUS_CONFIG[groupKey as TaskStatus];
        if (cfg) { mark = <TaskStatusMark status={groupKey} size={ROW_MARK} />; color = cfg.color; label = cfg.label; }
      } else if (groupBy === "priority") {
        const cfg = PRIORITY_CONFIG[groupKey as keyof typeof PRIORITY_CONFIG];
        if (cfg) { mark = <PriorityMark priority={groupKey} size={ROW_MARK} />; color = cfg.color; label = cfg.label; }
      } else if (groupBy === "assignee") {
        icon = groupKey === "Unassigned" ? "user-o" : "user";
        color = groupKey === "Unassigned" ? Theme.textMuted0 : Theme.accent;
        label = groupKey;
      } else if (groupBy === "tracker") {
        mark = <TrackerMark id={groupKey} size={ROW_MARK} silent />;
        label = trackerName(groupKey);
      } else if (groupBy === "plan") {
        icon = groupKey === "No Plan" ? "file-o" : "map-o";
        color = groupKey === "No Plan" ? Theme.textMuted0 : Theme.cyan;
        label = groupKey;
      }
      return [
        { kind: "header", key: `h:${groupKey}`, icon, mark, color, label, count: items.length },
        ...items.map((t): TaskListItem => ({ kind: "task", key: t._id, task: t })),
      ];
    },
    [groupedTasks, groupBy],
  );

  const taskListItems = useMemo((): TaskListItem[] => {
    const out = taskGroupOrder.flatMap(taskGroupItems);
    if (groupBy === "status" && TERMINAL_STATUSES.some((s) => groupedTasks[s]?.length)) {
      out.push({ kind: "doneToggle", key: "doneToggle" });
      if (showDone) out.push(...TERMINAL_STATUSES.flatMap(taskGroupItems));
    }
    return out;
  }, [taskGroupOrder, taskGroupItems, groupBy, groupedTasks, showDone]);

  const renderTaskListItem = useCallback(
    ({ item }: { item: TaskListItem }) => {
      if (item.kind === "header") {
        return (
          <RNView style={styles.sectionHeader}>
            <RNView style={styles.sectionMark}>{item.mark ?? <FontAwesome name={item.icon} size={11} color={item.color} />}</RNView>
            <RNText style={[styles.sectionTitle, { color: item.color }]}>
              {item.label} ({item.count})
            </RNText>
          </RNView>
        );
      }
      if (item.kind === "doneToggle") {
        return (
          <TouchableOpacity
            style={styles.doneToggle}
            onPress={() => setShowDone((v) => !v)}
            activeOpacity={0.7}
          >
            <FontAwesome
              name={showDone ? "chevron-up" : "chevron-down"}
              size={11}
              color={Theme.textMuted0}
            />
            <RNText style={styles.doneToggleText}>
              {showDone ? "Hide completed" : "Show completed"}
            </RNText>
          </TouchableOpacity>
        );
      }
      const t = item.task;
      const nest = viewNesting.get(t._id);
      const total = familyIndex.descendants.get(t._id) ?? 0;
      // Floated subtask: parent_id set but the tree kept it at depth 0
      // (parent filtered out), so name the parent.
      const parent = t.parent_id && (nest?.depth ?? 0) === 0
        ? (tasks[String(t.parent_id)] as TaskItem | undefined)
        : undefined;
      return (
        <TaskItemRow
          task={t}
          onPress={() => router.push(`/task/${t.short_id}` as any)}
          onLongPress={() => showTaskActions(t, updateTask)}
          indent={nest?.indent ?? 0}
          progress={familyIndex.progress.get(t._id)}
          hiddenDescendantCount={Math.max(0, total - (nest?.visibleDescendants ?? 0))}
          parentChip={parent ? { short_id: parent.short_id } : null}
          trackerMark={tracker.marks}
        />
      );
    },
    [router, updateTask, viewNesting, familyIndex, tasks, showDone, tracker.marks],
  );


  const renderPlanSection = useCallback(
    (status: string) => {
      const items = groupedPlans[status];
      if (!items?.length) return null;
      const cfg = PLAN_STATUS_CONFIG[status as keyof typeof PLAN_STATUS_CONFIG] ?? PLAN_STATUS_CONFIG.draft;
      return (
        <RNView key={status}>
          <RNView style={styles.sectionHeader}>
            <PlanStatusMark status={status} size={ROW_MARK} />
            <RNText style={[styles.sectionTitle, { color: cfg.color }]}>
              {cfg.label} ({items.length})
            </RNText>
          </RNView>
          {items.map((p) => (
            <PlanItemRow
              key={p._id}
              plan={p}
              onPress={() => router.push(`/plan/${p.short_id}` as any)}
            />
          ))}
        </RNView>
      );
    },
    [groupedPlans, router],
  );

  const renderDocItem = useCallback(
    ({ item }: { item: DocItem }) => (
      <DocItemRow doc={item} onPress={() => router.push(`/doc/${item._id}` as any)} />
    ),
    [router],
  );

  return (
    <RNView style={styles.container}>
      {/* The shared list header (Priorities draws the same), the segments on its surface. */}
      <ScreenHeader
        leading="menu"
        title={SEGMENT_LABELS[segment]}
        count={segment === "tasks" ? activeTaskCount : segment === "plans" ? activePlanCount : segment === "docs" ? docCount : 0}
        right={<>
          {(segment === "tasks" || segment === "docs") && !searchOpen && !searchInput && (
            <TouchableOpacity
              style={styles.headerIconBtn}
              onPress={() => setSearchOpen(true)}
              activeOpacity={0.7}
              hitSlop={{ top: 8, bottom: 8, left: 6, right: 6 }}
              accessibilityLabel={`Search ${SEGMENT_LABELS[segment].toLowerCase()}`}
            >
              <FontAwesome name="search" size={15} color={Theme.textMuted} />
            </TouchableOpacity>
          )}
          {segment !== "routines" && (
          <TouchableOpacity
            style={[styles.filterBtn, activeFilters.length > 0 && styles.filterBtnActive]}
            onPress={openFilterMenu}
            activeOpacity={0.7}
            accessibilityLabel={activeFilters.length > 0 ? `Filters, ${activeFilters.length} active` : "Filters"}
          >
            <FontAwesome name="sliders" size={13} color={activeFilters.length > 0 ? Theme.accent : Theme.textMuted} />
            {activeFilters.length > 0 && (
              <RNText style={styles.filterBtnCount}>{activeFilters.length}</RNText>
            )}
          </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.workspaceBtn} onPress={showWorkspacePicker} activeOpacity={0.7}>
            {teamId && activeTeam ? (
              <>
                <RNText style={styles.workspaceIcon}>
                  {ICON_EMOJI[activeTeam.icon || ""] || ""}
                </RNText>
                <RNText style={styles.workspaceName} numberOfLines={1}>{activeTeam.name}</RNText>
              </>
            ) : (
              <>
                <FontAwesome name="user" size={11} color={Theme.textMuted} />
                <RNText style={styles.workspaceName}>Personal</RNText>
              </>
            )}
            <FontAwesome name="chevron-down" size={8} color={Theme.textMuted0} />
          </TouchableOpacity>
        </>}
      >
      <RNView style={styles.segmentBar}>
        <RNView style={styles.segmentContainer}>
          {SEGMENTS.map((s) => (
            <TouchableOpacity
              key={s}
              style={[styles.segmentBtn, segment === s && styles.segmentBtnActive]}
              onPress={() => { setSegment(s); if (linked) router.setParams({ segment: undefined }); setSearchInput(""); setSearchQuery(""); setSearchOpen(false); }}
              activeOpacity={0.7}
            >
              <RNText style={[styles.segmentText, segment === s && styles.segmentTextActive]}>
                {SEGMENT_LABELS[s]}
              </RNText>
            </TouchableOpacity>
          ))}
        </RNView>
      </RNView>
      </ScreenHeader>

      {(activeFilters.length > 0 || ((segment === "tasks" || segment === "docs") && (searchOpen || searchInput))) && (
        <RNView style={styles.filterBar}>
          {activeFilters.length > 0 && (
            <RNView style={styles.activeFiltersRow}>
              {activeFilters.map((f) => (
                <TouchableOpacity key={f.key} style={styles.activeFilterChip} onPress={f.clear} activeOpacity={0.7}>
                  <RNText style={styles.activeFilterText}>{f.label}</RNText>
                  <FontAwesome name="times" size={9} color={Theme.textMuted} />
                </TouchableOpacity>
              ))}
            </RNView>
          )}

          {(segment === "tasks" || segment === "docs") && (searchOpen || searchInput) && (
            <RNView style={styles.searchBarRow}>
              <RNView style={styles.searchInputRow}>
                <FontAwesome name="search" size={13} color={Theme.textMuted0} style={{ marginRight: 8 }} />
                <TextInput
                  style={styles.searchInput}
                  value={searchInput}
                  onChangeText={handleSearchChange}
                  placeholder={segment === "tasks" ? "Filter tasks..." : "Filter docs..."}
                  placeholderTextColor={Theme.textMuted0}
                  autoCorrect={false}
                  autoCapitalize="none"
                  autoFocus={!searchInput}
                />
              </RNView>
              <TouchableOpacity
                onPress={() => { handleSearchChange(""); setSearchOpen(false); }}
                hitSlop={{ top: 10, bottom: 10, left: 6, right: 10 }}
              >
                <RNText style={styles.searchCancel}>Cancel</RNText>
              </TouchableOpacity>
            </RNView>
          )}
        </RNView>
      )}

      {segment === "docs" && filteredDocs.length > 0 ? (
        <FlatList
          data={filteredDocs}
          keyExtractor={docItemKey}
          renderItem={renderDocItem}
          initialNumToRender={16}
          maxToRenderPerBatch={16}
          windowSize={9}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Theme.textMuted} />
          }
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListFooterComponent={<RNView style={{ height: 80 }} />}
        />
      ) : segment === "tasks" && filteredTasks.length > 0 ? (
        <FlatList
          data={taskListItems}
          keyExtractor={taskItemKey}
          renderItem={renderTaskListItem}
          // Headings read the palette at render, which repaints in place.
          extraData={appearance}
          initialNumToRender={16}
          maxToRenderPerBatch={16}
          windowSize={9}
          refreshControl={
            <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Theme.textMuted} />
          }
          contentContainerStyle={styles.listContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          ListFooterComponent={<RNView style={{ height: 80 }} />}
        />
      ) : (
      <ScrollView
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Theme.textMuted} />
        }
        contentContainerStyle={styles.listContent}
        showsVerticalScrollIndicator={false}
      >
        {segment === "tasks" ? (
          <>
            {!tasksReady && tasksList.length === 0 ? (
              <RNView style={styles.emptyState}>
                <ActivityIndicator size="small" color={Theme.textMuted} />
              </RNView>
            ) : filteredTasks.length === 0 ? (
              <RNView style={styles.emptyState}>
                <FontAwesome name="check-square-o" size={32} color={Theme.textMuted0} />
                <RNText style={styles.emptyText}>No tasks</RNText>
                <RNText style={styles.emptySubtext}>
                  {searchQuery || activeFilters.length > 0 ? "Try a different filter" : "Create a task to get started"}
                </RNText>
              </RNView>
            ) : null}
          </>
        ) : segment === "plans" ? (
          <>
            {!plansReady && plansList.length === 0 ? (
              <RNView style={styles.emptyState}>
                <ActivityIndicator size="small" color={Theme.textMuted} />
              </RNView>
            ) : filteredPlans.length === 0 ? (
              <RNView style={styles.emptyState}>
                <FontAwesome name="map-o" size={32} color={Theme.textMuted0} />
                <RNText style={styles.emptyText}>No plans</RNText>
                <RNText style={styles.emptySubtext}>
                  {sourceFilter ? "Try a different filter" : "Plans group tasks toward a goal"}
                </RNText>
              </RNView>
            ) : (
              PLAN_STATUS_ORDER.map((s) => renderPlanSection(s))
            )}
          </>
        ) : segment === "routines" ? (
          <RNView style={styles.routines}>
            <RoutineList />
          </RNView>
        ) : (
          <>
            {!docsReady && docsList.length === 0 ? (
              <RNView style={styles.emptyState}>
                <ActivityIndicator size="small" color={Theme.textMuted} />
              </RNView>
            ) : filteredDocs.length === 0 ? (
              <RNView style={styles.emptyState}>
                <FontAwesome name="file-text-o" size={32} color={Theme.textMuted0} />
                <RNText style={styles.emptyText}>No docs</RNText>
                <RNText style={styles.emptySubtext}>
                  {searchQuery || docShelf ? "Try a different filter" : "Documents you write or star"}
                </RNText>
              </RNView>
            ) : null}
          </>
        )}
        <RNView style={{ height: 80 }} />
      </ScrollView>
      )}

      {segment === "tasks" && (
        <>
          <CreateTaskModal
            visible={showCreate}
            onClose={() => setShowCreate(false)}
            onCreate={handleCreateTask}
          />
          <RNView style={styles.fabContainer} pointerEvents="box-none">
            <TouchableOpacity
              style={styles.fab}
              onPress={() => setShowCreate(true)}
              activeOpacity={0.8}
              accessibilityRole="button"
              accessibilityLabel="New task"
            >
              <FontAwesome name="plus" size={16} color={Theme.textMuted} />
            </TouchableOpacity>
          </RNView>
        </>
      )}
    </RNView>
  );
}

const styles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  headerIconBtn: {
    width: 32,
    height: 30,
    alignItems: "center",
    justifyContent: "center",
  },
  filterBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    height: 30,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bg,
  },
  filterBtnActive: {
    borderColor: Theme.accent + "80",
    backgroundColor: Theme.accent + "14",
  },
  filterBtnCount: {
    fontSize: 12,
    fontWeight: "700",
    color: Theme.accent,
    fontVariant: ["tabular-nums"],
  },
  searchBarRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  searchCancel: {
    fontSize: 14,
    color: Theme.blue,
  },
  workspaceBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bg,
  },
  workspaceIcon: {
    fontSize: 13,
  },
  workspaceName: {
    fontSize: 13,
    fontWeight: "500",
    color: Theme.textMuted,
    maxWidth: 100,
  },
  segmentBar: {
    backgroundColor: Theme.bgAlt,
    paddingHorizontal: Spacing.lg,
    paddingBottom: Spacing.sm,
  },
  segmentContainer: {
    flexDirection: "row",
    backgroundColor: Theme.bgHighlight,
    borderRadius: 8,
    padding: 2,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: 6,
    alignItems: "center",
  },
  segmentBtnActive: {
    backgroundColor: Theme.bg,
  },
  segmentText: {
    fontSize: 13,
    fontWeight: "600",
    color: Theme.textMuted0,
  },
  segmentTextActive: {
    color: Theme.text,
  },
  filterBar: {
    backgroundColor: Theme.bgAlt,
    paddingHorizontal: Spacing.md,
    paddingTop: Spacing.xs,
    paddingBottom: Spacing.xs,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
    gap: 6,
  },
  activeFiltersRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
    paddingBottom: 4,
  },
  activeFilterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    backgroundColor: Theme.accent + "18",
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.accent + "40",
  },
  activeFilterText: {
    fontSize: 11,
    fontWeight: "600",
    color: Theme.accent,
  },
  searchInputRow: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    backgroundColor: Theme.bg,
    borderRadius: 10,
    paddingHorizontal: Spacing.md,
    height: 34,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  searchInput: {
    flex: 1,
    fontSize: 15,
    color: Theme.text,
    paddingVertical: 0,
  },
  // Room under the last row for the floating + (48pt, 24pt up), so the
  // last row's time can scroll clear of it.
  listContent: {
    paddingBottom: 88,
  },
  routines: {
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.md,
  },
  // The mark and its gap match a row's (TaskItem, PlanItem), so a heading's
  // mark and words sit in the same columns as the rows under it.
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.sm,
    backgroundColor: Theme.bgAlt,
  },
  sectionMark: { width: ROW_MARK, alignItems: "center" },
  sectionTitle: {
    fontSize: 12,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.5,
  },
  emptyState: {
    alignItems: "center",
    paddingVertical: 60,
    gap: 8,
  },
  emptyText: {
    fontSize: 17,
    fontWeight: "600",
    color: Theme.textMuted,
  },
  emptySubtext: {
    fontSize: 14,
    color: Theme.textMuted0,
  },
  doneToggle: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    paddingVertical: 14,
    borderTopWidth: 1,
    borderTopColor: Theme.bgHighlight,
    marginTop: Spacing.sm,
  },
  doneToggleText: {
    fontSize: 13,
    color: Theme.textMuted0,
    fontWeight: "500",
  },
  fabContainer: {
    position: "absolute",
    bottom: 24,
    right: 20,
    zIndex: 100,
    elevation: 100,
  },
  fab: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: Theme.bgAlt,
    borderWidth: 1,
    borderColor: Theme.border,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 4,
  },
}));

const modalStyles = themedStyles((Theme) => StyleSheet.create({
  container: { flex: 1, backgroundColor: Theme.bg },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: Spacing.lg,
    paddingTop: Spacing.lg,
    paddingBottom: Spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Theme.borderLight,
  },
  title: { fontSize: 18, fontWeight: "600", color: Theme.text },
  body: { flex: 1, paddingHorizontal: Spacing.lg, paddingTop: Spacing.md },
  label: {
    fontSize: 13,
    fontWeight: "600",
    color: Theme.textMuted,
    marginBottom: 6,
    marginTop: Spacing.md,
  },
  input: {
    backgroundColor: Theme.bgAlt,
    borderRadius: 10,
    paddingHorizontal: Spacing.md,
    paddingVertical: 10,
    fontSize: 15,
    color: Theme.text,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: Theme.borderLight,
  },
  priorityRow: {
    flexDirection: "row",
    gap: 8,
  },
  priorityBtn: {
    flex: 1,
    paddingVertical: 8,
    borderRadius: 8,
    borderWidth: 1.5,
    borderColor: Theme.borderLight,
    alignItems: "center",
  },
  priorityBtnText: {
    fontSize: 13,
    fontWeight: "600",
    color: Theme.textMuted,
  },
  footer: {
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 10,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: Theme.borderLight,
  },
  cancelBtn: { paddingHorizontal: 16, paddingVertical: 10 },
  cancelBtnText: { fontSize: 15, color: Theme.textMuted },
  submitBtn: {
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: Theme.accent,
  },
  submitBtnText: { fontSize: 15, fontWeight: "600", color: Theme.bg },
}));
