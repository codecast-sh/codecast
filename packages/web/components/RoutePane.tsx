// The route map and the one pane renderer.
//
// A pane is "a route rendered somewhere": the whole surface of a plain tab,
// or one cell of a split stage. Both feed a path through matchRoute and mount
// the lazy page under a TabParamsCtx — the pane-local `navigate` is what lets
// a page live in a split cell and keep its URL-driven state without knowing
// where it is mounted. Extracted from TabContent so the split renderer can
// reuse it without a cycle; the lazy registry itself stays in lib/tabLazyPages
// (the Fast Refresh boundary rule).

import { Suspense, useCallback, useMemo, useRef } from "react";
import { lazyPage } from "../lib/tabLazyPages";
import { isFullWidthRoute, PageShell } from "../lib/pageLayout";
import { RouteFallback } from "./RouteFallback";
import { TabPaneCtx, TabParamsCtx, parseTabLocation } from "../lib/tabParams";

const Tasks = lazyPage("@/app/tasks/page", () => import("@/app/tasks/page"));
const Docs = lazyPage("@/app/docs/page", () => import("@/app/docs/page"));
const Capabilities = lazyPage("@/app/capabilities/page", () => import("@/app/capabilities/page"));
const AgentFeatures = lazyPage("@/app/agent-features/page", () => import("@/app/agent-features/page"));
const Week = lazyPage("@/app/week/page", () => import("@/app/week/page"));
const Priorities = lazyPage("@/app/priorities/page", () => import("@/app/priorities/page"));
const Priority = lazyPage("@/app/priorities/[id]/page", () => import("@/app/priorities/[id]/page"));
const DocDetail = lazyPage("@/app/docs/[id]/page", () => import("@/app/docs/[id]/page"));
const Plans = lazyPage("@/app/plans/page", () => import("@/app/plans/page"));
const Calls = lazyPage("@/app/calls/page", () => import("@/app/calls/page"));
const PlanDetail = lazyPage("@/app/plans/[id]/page", () => import("@/app/plans/[id]/page"));
const ProjectDetail = lazyPage("@/app/projects/[id]/page", () => import("@/app/projects/[id]/page"));
const Goals = lazyPage("@/app/goals/page", () => import("@/app/goals/page"));
const Goal = lazyPage("@/app/goals/[id]/page", () => import("@/app/goals/[id]/page"));
const Projects = lazyPage("@/app/projects/page", () => import("@/app/projects/page"));
const Conversation = lazyPage("@/app/conversation/[id]/page", () => import("@/app/conversation/[id]/page"));
const ConversationDiff = lazyPage("@/app/conversation/[id]/diff/page", () => import("@/app/conversation/[id]/diff/page"));
const Inbox = lazyPage("@/app/inbox/page", () => import("@/app/inbox/page"));
const Feed = lazyPage("@/app/feed/page", () => import("@/app/feed/page"));
// What the team shipped and why, one day as an edition (changes-page.md).
const Changes = lazyPage("@/app/changes/page", () => import("@/app/changes/page"));
const Deploys = lazyPage("@/app/deploys/page", () => import("@/app/deploys/page"));
// One day of what each person typed into sessions, a column each.
const Prompts = lazyPage("@/app/prompts/page", () => import("@/app/prompts/page"));
const Mods = lazyPage("@/app/mods/page", () => import("@/app/mods/page"));
const ModPane = lazyPage("@/app/m/page", () => import("@/app/m/page"));
const ModObjects = lazyPage("@/app/objects/page", () => import("@/app/objects/page"));
const ModObject = lazyPage("@/app/o/page", () => import("@/app/o/page"));
const Crosstalk = lazyPage("@/app/crosstalk/page", () => import("@/app/crosstalk/page"));
const SessionMap = lazyPage("@/app/map/page", () => import("@/app/map/page"));
// A web page as a pane: the address rides the query string (?u= / ?watch=).
const Browser = lazyPage("@/app/browser/page", () => import("@/app/browser/page"));
const Simulator = lazyPage("@/app/simulator/page", () => import("@/app/simulator/page"));
const Triage = lazyPage("@/app/triage/page", () => import("@/app/triage/page"));
// One component for the Org screen and every object's sheet on it, so opening
// a sheet reconciles instead of remounting the screen (the conversation and
// the map keep their place).
const OrgScope = lazyPage("@/app/org/[id]/page", () => import("@/app/org/[id]/page"));
const Chat = lazyPage("@/app/chat/page", () => import("@/app/chat/page"));
const Community = lazyPage("@/app/community/page", () => import("@/app/community/page"));
const Workflows = lazyPage("@/app/workflows/dashboard", () => import("@/app/workflows/dashboard"));
const Routines = lazyPage("@/app/workflows/page", () => import("@/app/workflows/page"));
const WorkflowRun = lazyPage("@/app/workflows/runs/[id]/page", () => import("@/app/workflows/runs/[id]/page"));
// Triggers (renamed from "Schedules"; /schedules stays routable as an alias).
const Triggers = lazyPage("@/app/triggers/page", () => import("@/app/triggers/page"));
const TriggerDetail = lazyPage("@/app/triggers/[id]/page", () => import("@/app/triggers/[id]/page"));
const Sessions = lazyPage("@/app/sessions/page", () => import("@/app/sessions/page"));
const Resources = lazyPage("@/app/resources/page", () => import("@/app/resources/page"));
const Anchor = lazyPage("@/app/anchor/page", () => import("@/app/anchor/page"));
const TeamActivity = lazyPage("@/app/team/activity/page", () => import("@/app/team/activity/page"));
const TeamCharts = lazyPage("@/app/team/charts/page", () => import("@/app/team/charts/page"));
const TeamMember = lazyPage("@/app/team/[username]/page", () => import("@/app/team/[username]/page"));
const Search = lazyPage("@/app/search/page", () => import("@/app/search/page"));
const Windows = lazyPage("@/app/windows/page", () => import("@/app/windows/page"));
// A standalone route (it wraps its own DashboardLayout, which steps aside when
// nested) that the tab shell must still draw: a tab adopts any in-shell path.
const Orchestration = lazyPage("@/app/orchestration/page", () => import("@/app/orchestration/page"));
const ConfigPage = lazyPage("@/app/config/page", () => import("@/app/config/page"));
const Memory = lazyPage("@/app/memory/page", () => import("@/app/memory/page"));
const Evals = lazyPage("@/app/evals/page", () => import("@/app/evals/page"));
const Ops = lazyPage("@/app/ops/page", () => import("@/app/ops/page"));
const Files = lazyPage("@/app/files/page", () => import("@/app/files/page"));
const Vault = lazyPage("@/app/vault/page", () => import("@/app/vault/page"));
const Artifacts = lazyPage("@/app/artifacts/page", () => import("@/app/artifacts/page"));
const Notifications = lazyPage("@/app/notifications/page", () => import("@/app/notifications/page"));
// The decision queue: one question at a time, full width.
const Decisions = lazyPage("@/app/decisions/page", () => import("@/app/decisions/page"));
// The flows app: every flow, from a finding to a shipped, watched change (the-line-end-to-end.md LE13).
const Flows = lazyPage("@/app/flows/page", () => import("@/app/flows/page"));
const FlowSettings = lazyPage("@/app/flows/settings/page", () => import("@/app/flows/settings/page"));
const FlowPipeline = lazyPage("@/app/flows/pipeline/page", () => import("@/app/flows/pipeline/page"));
const FlowTrace = lazyPage("@/app/flows/trace/[ref]/page", () => import("@/app/flows/trace/[ref]/page"));
// One flow's page, by its owner's handle (flows.md FL0).
const Flow = lazyPage("@/app/flows/[flow]/page", () => import("@/app/flows/[flow]/page"));
// The addresses from before /flows, each a redirect to its place there.
const Line = lazyPage("@/app/line/page", () => import("@/app/line/page"));
const Expectations = lazyPage("@/app/expectations/page", () => import("@/app/expectations/page"));
const Trial = lazyPage("@/app/trial/page", () => import("@/app/trial/page"));
const ProductViewPage = lazyPage("@/app/view/page", () => import("@/app/view/page"));
const LineSettings = lazyPage("@/app/line/settings/page", () => import("@/app/line/settings/page"));
const LineTrace = lazyPage("@/app/line/trace/[ref]/page", () => import("@/app/line/trace/[ref]/page"));
const LineWorkspace = lazyPage("@/app/line/[project]/page", () => import("@/app/line/[project]/page"));
const DecisionDetail = lazyPage("@/app/decisions/[id]/page", () => import("@/app/decisions/[id]/page"));
const DecisionStacks = lazyPage("@/app/decisions/stacks/page", () => import("@/app/decisions/stacks/page"));
const DecisionStack = lazyPage("@/app/decisions/stacks/[id]/page", () => import("@/app/decisions/stacks/[id]/page"));
// The Threads inbox: every conversation the viewer is in, one page.
const Threads = lazyPage("@/app/threads/page", () => import("@/app/threads/page"));
const AdminDaemonLogs = lazyPage("@/app/admin/daemon-logs/page", () => import("@/app/admin/daemon-logs/page"));
// Code review pages open in the shell like any other detail view.
const PrView = lazyPage("@/app/pr/[owner]/[repo]/[number]/page", () => import("@/app/pr/[owner]/[repo]/[number]/page"));
const CommitView = lazyPage("@/app/commit/[owner]/[repo]/[sha]/page", () => import("@/app/commit/[owner]/[repo]/[sha]/page"));
const CommitCi = lazyPage("@/app/ci/[owner]/[repo]/[sha]/page", () => import("@/app/ci/[owner]/[repo]/[sha]/page"));
// Browsing a repository. The file path a tree or blob is showing rides in the
// query string (`?path=`), so every route here is a fixed set of segments.
const RepoIndex = lazyPage("@/app/repo/page", () => import("@/app/repo/page"));
const RepoHome = lazyPage("@/app/repo/[owner]/[name]/page", () => import("@/app/repo/[owner]/[name]/page"));
const RepoCommits = lazyPage("@/app/repo/[owner]/[name]/commits/[ref]/page", () => import("@/app/repo/[owner]/[name]/commits/[ref]/page"));
const RepoCompare = lazyPage("@/app/repo/[owner]/[name]/compare/[range]/page", () => import("@/app/repo/[owner]/[name]/compare/[range]/page"));
const RepoBranches = lazyPage("@/app/repo/[owner]/[name]/branches/page", () => import("@/app/repo/[owner]/[name]/branches/page"));
const RepoWorktrees = lazyPage("@/app/repo/[owner]/[name]/worktrees/page", () => import("@/app/repo/[owner]/[name]/worktrees/page"));
const RepoTags = lazyPage("@/app/repo/[owner]/[name]/tags/page", () => import("@/app/repo/[owner]/[name]/tags/page"));
const RepoPulls = lazyPage("@/app/repo/[owner]/[name]/pulls/page", () => import("@/app/repo/[owner]/[name]/pulls/page"));
const RepoSessions = lazyPage("@/app/repo/[owner]/[name]/sessions/page", () => import("@/app/repo/[owner]/[name]/sessions/page"));
const RepoSearch = lazyPage("@/app/repo/[owner]/[name]/search/page", () => import("@/app/repo/[owner]/[name]/search/page"));
const RepoTree = lazyPage("@/app/repo/[owner]/[name]/tree/[ref]/page", () => import("@/app/repo/[owner]/[name]/tree/[ref]/page"));
const RepoBlob = lazyPage("@/app/repo/[owner]/[name]/blob/[ref]/page", () => import("@/app/repo/[owner]/[name]/blob/[ref]/page"));

type RouteEntry = {
  pattern: RegExp;
  paramNames: string[];
  component: React.LazyExoticComponent<any>;
};

const ROUTES: RouteEntry[] = [
  // Parameterized routes first (more specific)
  { pattern: /^\/conversation\/([^/]+)\/diff$/, paramNames: ["id"], component: ConversationDiff },
  { pattern: /^\/conversation\/([^/]+)$/, paramNames: ["id"], component: Conversation },
  // Same component as the list: /tasks and /tasks/<id> share one <Tasks> so
  // selecting a task reconciles (instant) instead of swapping components (re-mount).
  { pattern: /^\/tasks\/([^/]+)$/, paramNames: ["id"], component: Tasks },
  // Same component for list and detail (the /tasks/<id> trick): selecting a
  // call reconciles beside the list instead of remounting the page.
  { pattern: /^\/calls\/([^/]+)$/, paramNames: ["id"], component: Calls },
  { pattern: /^\/docs\/([^/]+)$/, paramNames: ["id"], component: DocDetail },
  { pattern: /^\/plans\/([^/]+)$/, paramNames: ["id"], component: PlanDetail },
  { pattern: /^\/triggers\/([^/]+)$/, paramNames: ["id"], component: TriggerDetail },
  { pattern: /^\/decisions\/stacks$/, paramNames: [], component: DecisionStacks },
  { pattern: /^\/decisions\/stacks\/([^/]+)$/, paramNames: ["id"], component: DecisionStack },
  { pattern: /^\/decisions\/([^/]+)$/, paramNames: ["id"], component: DecisionDetail },
  { pattern: /^\/schedules\/([^/]+)$/, paramNames: ["id"], component: TriggerDetail },
  // A task opened from inside a project keeps the project mounted, same trick
  // as /tasks/<id>: one component for both URLs, so selecting a task
  // reconciles beside the project's list instead of navigating away from it.
  { pattern: /^\/projects\/([^/]+)\/([^/]+)$/, paramNames: ["id", "taskId"], component: ProjectDetail },
  { pattern: /^\/projects\/([^/]+)$/, paramNames: ["id"], component: ProjectDetail },
  { pattern: /^\/pr\/([^/]+)\/([^/]+)\/([^/]+)$/, paramNames: ["owner", "repo", "number"], component: PrView },
  { pattern: /^\/pr\/([^/]+)\/([^/]+)\/([^/]+)\/([^/]+)$/, paramNames: ["owner", "repo", "number", "view"], component: PrView },
  { pattern: /^\/commit\/([^/]+)\/([^/]+)\/([^/]+)$/, paramNames: ["owner", "repo", "sha"], component: CommitView },
  { pattern: /^\/ci\/([^/]+)\/([^/]+)\/([^/]+)$/, paramNames: ["owner", "repo", "sha"], component: CommitCi },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/tree\/([^/]+)$/, paramNames: ["owner", "name", "ref"], component: RepoTree },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/blob\/([^/]+)$/, paramNames: ["owner", "name", "ref"], component: RepoBlob },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/commits\/([^/]+)$/, paramNames: ["owner", "name", "ref"], component: RepoCommits },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/compare\/([^/]+)$/, paramNames: ["owner", "name", "range"], component: RepoCompare },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/branches$/, paramNames: ["owner", "name"], component: RepoBranches },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/worktrees$/, paramNames: ["owner", "name"], component: RepoWorktrees },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/tags$/, paramNames: ["owner", "name"], component: RepoTags },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/pulls$/, paramNames: ["owner", "name"], component: RepoPulls },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/sessions$/, paramNames: ["owner", "name"], component: RepoSessions },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)\/search$/, paramNames: ["owner", "name"], component: RepoSearch },
  { pattern: /^\/repo\/([^/]+)\/([^/]+)$/, paramNames: ["owner", "name"], component: RepoHome },
  // Same component as the bare route, so opening a channel reconciles in place
  // instead of remounting the whole surface and losing the scroll position.
  { pattern: /^\/chat\/([^/]+)$/, paramNames: ["channelId"], component: Chat },
  { pattern: /^\/community\/([^/]+)$/, paramNames: ["channelId"], component: Community },
  { pattern: /^\/team\/activity$/, paramNames: [], component: TeamActivity },
  { pattern: /^\/team\/charts$/, paramNames: [], component: TeamCharts },
  { pattern: /^\/team\/([^/]+)$/, paramNames: ["username"], component: TeamMember },
  // Static routes
  { pattern: /^\/tasks$/, paramNames: [], component: Tasks },
  { pattern: /^\/docs$/, paramNames: [], component: Docs },
  { pattern: /^\/capabilities$/, paramNames: [], component: Capabilities },
  { pattern: /^\/agent-features$/, paramNames: [], component: AgentFeatures },
  { pattern: /^\/week$/, paramNames: [], component: Week },
  { pattern: /^\/priorities$/, paramNames: [], component: Priorities },
  { pattern: /^\/priorities\/([^/]+)$/, paramNames: ["id"], component: Priority },
  { pattern: /^\/plans$/, paramNames: [], component: Plans },
  { pattern: /^\/goals$/, paramNames: [], component: Goals },
  { pattern: /^\/goals\/([^/]+)$/, paramNames: ["id"], component: Goal },
  { pattern: /^\/projects$/, paramNames: [], component: Projects },
  { pattern: /^\/calls$/, paramNames: [], component: Calls },
  { pattern: /^\/inbox$/, paramNames: [], component: Inbox },
  { pattern: /^\/feed$/, paramNames: [], component: Feed },
  { pattern: /^\/changes$/, paramNames: [], component: Changes },
  { pattern: /^\/deploys$/, paramNames: [], component: Deploys },
  { pattern: /^\/prompts$/, paramNames: [], component: Prompts },
  { pattern: /^\/mods$/, paramNames: [], component: Mods },
  { pattern: /^\/m\/([^/]+)$/, paramNames: ["mod"], component: ModPane },
  { pattern: /^\/m\/([^/]+)\/([^/]+)$/, paramNames: ["mod", "pane"], component: ModPane },
  { pattern: /^\/objects\/([^/]+)$/, paramNames: ["prefix"], component: ModObjects },
  { pattern: /^\/o\/([^/]+)$/, paramNames: ["id"], component: ModObject },
  { pattern: /^\/crosstalk$/, paramNames: [], component: Crosstalk },
  { pattern: /^\/map$/, paramNames: [], component: SessionMap },
  { pattern: /^\/browser$/, paramNames: [], component: Browser },
  { pattern: /^\/simulator$/, paramNames: [], component: Simulator },
  { pattern: /^\/triage$/, paramNames: [], component: Triage },
  { pattern: /^\/org$/, paramNames: [], component: OrgScope },
  { pattern: /^\/org\/([^/]+)$/, paramNames: ["id"], component: OrgScope },
  { pattern: /^\/org\/([^/]+)\/([^/]+)$/, paramNames: ["view", "id"], component: OrgScope },
  { pattern: /^\/chat$/, paramNames: [], component: Chat },
  { pattern: /^\/community$/, paramNames: [], component: Community },
  { pattern: /^\/workflows$/, paramNames: [], component: Workflows },
  { pattern: /^\/routines$/, paramNames: [], component: Routines },
  { pattern: /^\/workflows\/runs\/([^/]+)$/, paramNames: ["id"], component: WorkflowRun },
  { pattern: /^\/triggers$/, paramNames: [], component: Triggers },
  { pattern: /^\/schedules$/, paramNames: [], component: Triggers },
  { pattern: /^\/sessions$/, paramNames: [], component: Sessions },
  { pattern: /^\/resources$/, paramNames: [], component: Resources },
  { pattern: /^\/anchor$/, paramNames: [], component: Anchor },
  { pattern: /^\/repo$/, paramNames: [], component: RepoIndex },
  { pattern: /^\/search$/, paramNames: [], component: Search },
  { pattern: /^\/files$/, paramNames: [], component: Files },
  { pattern: /^\/vault$/, paramNames: [], component: Vault }, // the team Vault; old /vault?f=… Files links redirect to /files
  { pattern: /^\/pages$/, paramNames: [], component: Artifacts },
  { pattern: /^\/artifacts$/, paramNames: [], component: Artifacts }, // pre-rename alias for /pages
  { pattern: /^\/windows$/, paramNames: [], component: Windows },
  { pattern: /^\/orchestration$/, paramNames: [], component: Orchestration },
  { pattern: /^\/config$/, paramNames: [], component: ConfigPage },
  { pattern: /^\/memory$/, paramNames: [], component: Memory },
  // One component for the area and every view under it, so moving between
  // Evals views reconciles instead of remounting the shell.
  { pattern: /^\/evals$/, paramNames: [], component: Evals },
  { pattern: /^\/evals\/(.+)$/, paramNames: ["rest"], component: Evals },
  // Ops likewise: one component for the tabs and the detail pages.
  { pattern: /^\/ops$/, paramNames: [], component: Ops },
  { pattern: /^\/ops\/(.+)$/, paramNames: ["rest"], component: Ops },
  { pattern: /^\/notifications$/, paramNames: [], component: Notifications },
  { pattern: /^\/decisions$/, paramNames: [], component: Decisions },
  { pattern: /^\/flows$/, paramNames: [], component: Flows },
  { pattern: /^\/line$/, paramNames: [], component: Line },
  { pattern: /^\/expectations$/, paramNames: [], component: Expectations },
  { pattern: /^\/trial$/, paramNames: [], component: Trial },
  { pattern: /^\/view$/, paramNames: [], component: ProductViewPage },
  { pattern: /^\/line\/settings$/, paramNames: [], component: LineSettings },
  { pattern: /^\/line\/trace\/([^/]+)$/, paramNames: ["ref"], component: LineTrace },
  { pattern: /^\/line\/([^/]+)$/, paramNames: ["project"], component: LineWorkspace },
  { pattern: /^\/flows\/settings$/, paramNames: [], component: FlowSettings },
  { pattern: /^\/flows\/pipeline$/, paramNames: [], component: FlowPipeline },
  { pattern: /^\/flows\/trace\/([^/]+)$/, paramNames: ["ref"], component: FlowTrace },
  { pattern: /^\/flows\/([^/]+)$/, paramNames: ["flow"], component: Flow },
  { pattern: /^\/threads$/, paramNames: [], component: Threads },
  { pattern: /^\/admin\/daemon-logs$/, paramNames: [], component: AdminDaemonLogs },
];

function matchRoute(path: string): { component: React.LazyExoticComponent<any>; params: Record<string, string> } | null {
  const pathOnly = path.split("?")[0].split("#")[0];
  for (const route of ROUTES) {
    const match = pathOnly.match(route.pattern);
    if (match) {
      const params: Record<string, string> = {};
      route.paramNames.forEach((name, i) => { params[name] = match[i + 1]; });
      return { component: route.component, params };
    }
  }
  return null;
}

interface PaneScope {
  tabId: string;
  path: string;
  isActive: boolean;
  /** On screen without keyboard focus (a split sibling). Defaults to isActive. */
  isVisible?: boolean;
  navigate?: (path: string, mode: "push" | "replace") => void;
  /** Set when this pane is a stage leaf: a page that draws its own header
   *  hosts the pane's close and expand controls (components/browser). */
  leafId?: string;
}

/** The TabParamsCtx value for one pane, and the route it matched. Every pane
 *  provides it, a route pane here and a session pane in the stage, so
 *  useTabActive answers for the pane a page sits in. */
export function usePaneScope({ tabId, path, isActive, isVisible, navigate, leafId }: PaneScope) {
  const matched = useMemo(() => matchRoute(path), [path]);
  const ctxValue = useMemo(() => {
    return {
      tabId,
      ...parseTabLocation(path),
      params: matched?.params ?? {},
      isActive,
      isVisible: isVisible ?? isActive,
      navigate,
      leafId,
    };
  }, [tabId, path, matched, isActive, isVisible, navigate, leafId]);
  // The pane's path for a handler to read when it runs, without re-rendering
  // the reader on every navigation inside the pane.
  const pathRef = useRef(path);
  pathRef.current = path;
  const getPath = useCallback(() => parseTabLocation(pathRef.current).pathname, []);
  const paneValue = useMemo(
    () => ({ tabId, isActive, isVisible: isVisible ?? isActive, navigate, leafId, getPath }),
    [tabId, isActive, isVisible, navigate, leafId, getPath],
  );
  return { matched, ctxValue, paneValue };
}

/**
 * One route, rendered as a pane. `navigate` makes the pane self-routing (the
 * TabParamsCtx contract): with it set, `useRouter().push` from inside re-points
 * this pane instead of moving the tab.
 */
export function RoutePane(props: PaneScope) {
  const { matched, ctxValue, paneValue } = usePaneScope(props);

  if (!matched) return null;
  const Component = matched.component;

  const page = (
    <TabPaneCtx.Provider value={paneValue}>
    <TabParamsCtx.Provider value={ctxValue}>
      <Suspense fallback={<RouteFallback />}>
        <Component />
      </Suspense>
    </TabParamsCtx.Provider>
    </TabPaneCtx.Provider>
  );

  // Full-width pages own their scroll/padding; everything else gets the shared
  // PageShell so it is padded and centered (the global "always pad views" rule).
  return isFullWidthRoute(ctxValue.pathname) ? (
    page
  ) : (
    <PageShell pathname={ctxValue.pathname}>{page}</PageShell>
  );
}
