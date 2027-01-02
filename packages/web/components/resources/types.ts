import type { ResourceProcess } from "@codecast/shared/contracts";
// The resource monitor's view contract. The page renders only these shapes:
// machines come from the machineResources feed joined to the device roster,
// sessions from the managed fleet joined to canonical inbox rows, and the
// offload plan from lib/resourceOffload's pure planner. Nothing here is
// computed from a session's title or repo; every readiness claim arrives
// from the planner with its evidence.
import type {
  MachineResourceSnapshot,
  ResourceIncident,
  ResourcePoint,
} from "@codecast/shared/contracts";
import type { MigrationRowStatus } from "../../lib/migrationPlan";
import type { MoveRehearsal } from "@codecast/shared/contracts/moveRehearsal";

export type MachineRole = "local" | "cloud_linux" | "cloud_mac";

export type ResourceMachine = {
  deviceId: string;
  name: string;
  role: MachineRole;
  platform: string;
  online: boolean;
  /** A cloud host that is stopped but boots when work arrives. */
  asleep?: boolean;
  /** When the server last received a snapshot; undefined = never reported. */
  receivedAt?: number;
  snapshot?: MachineResourceSnapshot;
  /** Display only. A sampled process may outlive its managed session. */
  sessionTitles?: ReadonlyMap<string, string>;
  history: ResourcePoint[];
  /** Sessions a person put at background priority here (the daemon lowers their processes). */
  backgroundSessions?: string[];
};

export type ResourceSessionState = "working" | "needs_input" | "idle" | "hibernated" | "dead";

export type ResourceSession = {
  sessionId: string;
  conversationId?: string;
  shortId?: string;
  title: string;
  projectPath?: string;
  agentType?: string;
  deviceId?: string;
  state: ResourceSessionState;
  lastActiveAt?: number;
  pinned?: boolean;
};

export type OffloadReadiness = "ready" | "preflight_required" | "blocked" | "unsupported";

export type OffloadDestination = {
  deviceId: string;
  name: string;
  role: MachineRole;
  online: boolean;
  asleep?: boolean;
  /** The destination's latest fresh sample; absent means its load is unknown, never idle. */
  sample?: ResourcePoint;
  /** Undefined means the cost is unknown, never free. */
  costPerHour?: number;
};

export type OffloadCandidate = {
  sessionId: string;
  /** Concrete, measured reason this session is worth moving. */
  reason: string;
  confidence: "high" | "medium" | "low";
  /** A range: resident memory counts shared pages, so relief is never exact. */
  relief: { cpu?: number; rssLow?: number; rssHigh?: number };
  staysLocal: Array<{ label: string; pid?: number; cpu?: number; rss?: number; why: string }>;
  /** Every process the move stops on this machine, busiest first: the agent's
   *  tree, and what it left running outside it (`detached`: a tmux pane or a
   *  backgrounded job), which the source stops once the handoff succeeds. */
  stops: Array<{ label: string; pid: number; cpu: number; rss: number; detached?: ResourceProcess["detached"] }>;
  disruption: "idle" | "between_turns" | "mid_turn";
  perDestination: Record<string, {
    readiness: OffloadReadiness;
    /** Hard stops. Never overridable from this surface. */
    blockers: string[];
    /** Checks that passed, from preflight or the server dry run. */
    passed?: string[];
    /**
     * Prerequisites no automated check can prove (project secrets, local
     * devices, browser logins). The user may attest to them per session;
     * attesting never marks them verified.
     */
    pending: string[];
    /** Worth knowing, never a reason to stay (helpers the laptop's hooks call that the host lacks). */
    notes?: string[];
    /** Why this destination fits or does not, from observed work (e.g. Xcode seen). */
    fit?: string;
    /** The source machine's dry run of this move, while it runs and once it answers. */
    rehearsal?: OffloadRehearsal;
  }>;
  /** Observed evidence that the session needs macOS, if any. */
  requiresMac?: string;
  suggestedDestinationId?: string;
};

export type OffloadPlan = {
  deviceId: string;
  /** The source's sample the plan was built from: the base every "after the move" figure is computed against. */
  sourceSample: ResourcePoint;
  /** When the source's process list was captured, if earlier than the sample: per-session usage is that old. */
  usageAt?: number;
  /** Sustained pressure on the source, when there is any; a plan is offered either way. */
  incident: ResourceIncident | null;
  generatedAt: number;
  destinations: OffloadDestination[];
  candidates: OffloadCandidate[];
  notOffered: Array<{ sessionId: string; reason: string }>;
  /** Sessions that stay on this machine while doing real work, heaviest first:
   *  what moving cannot relieve, with the background priority that can. */
  staying: StayingSession[];
};

export type StayingSession = {
  sessionId: string;
  reason: string;
  cpu: number;
  rss: number;
  /** A person asked for background priority. */
  background: boolean;
  /** Why this machine cannot run it at background priority; an older request can still be cleared. */
  backgroundBlocked?: string;
  /** How many of its processes the daemon reports lowered. */
  lowered: number;
  processCount: number;
};

export type OffloadRunRow = {
  sessionId: string;
  destinationId: string;
  status: MigrationRowStatus;
  error?: string;
  startedAt?: number;
};

export type OffloadRun = {
  batchId: string;
  /** The Move press that started it; one press makes a batch per destination. */
  clientBatchId?: string;
  createdAt: number;
  waitForTurnMs: number;
  rows: OffloadRunRow[];
  /** Why cancelling is not possible yet, e.g. the batch is still being created. */
  cancelUnavailable?: string;
  /** When the last row reached a terminal state. */
  finishedAt?: number;
  /** Machine samples bracketing the batch; `after` counts only if taken after finishedAt. */
  measured?: { before: ResourcePoint; after?: ResourcePoint };
};

export type OffloadSelection = {
  sessionId: string;
  destinationId: string;
  /** The pending items the user confirmed they checked, verbatim. */
  attested: string[];
  /** Repositories and folders the move brings beside the session's checkout. */
  bring?: string[];
};

export type OffloadRehearsal =
  | { status: "pending" }
  | { status: "failed"; error: string }
  | { status: "done"; result: MoveRehearsal };

/**
 * Every callback is optional. An absent callback renders its control
 * disabled with the reason, so a fixture can never imply a live operation.
 */
export type ResourceActions = {
  onOpenSession?: (sessionId: string) => void;
  onPark?: (sessionIds: string[]) => void;
  onResume?: (sessionIds: string[]) => void;
  onPreflight?: (selections: OffloadSelection[]) => void;
  /** Ask the source machine to rehearse these moves (each takes a snapshot and an ssh round trip, so only ticked ones). */
  onRehearse?: (selections: OffloadSelection[]) => void;
  /** Always the safe mode: waits for a turn boundary, never interrupts. Returns the
   *  launch's client batch id, which its runs carry, or nothing when it did not start. */
  onStartOffload?: (selections: OffloadSelection[], opts: { waitForTurnMs: number }) => string | undefined;
  onRetry?: (batchId: string, sessionId: string) => void;
  onCancel?: (batchId: string) => void;
  /** Background priority for a session's processes on one machine, or back. */
  onSetBackground?: (deviceId: string, sessionId: string, background: boolean) => void;
};

export type WorkQueueRow = import("@codecast/convex/convex/workQueue").QueueRow & {
  /** The priority's workspace, for the chip's mark (null: not among the viewer's ranks). */
  workspace: string | null;
  /** Who asked for it, when that is not the viewer. */
  ownerName: string | null;
};

/** The work queue as /resources draws it (hooks/useWorkQueue useWorkQueueView). */
export type WorkQueueView = {
  /** Waiting rows in queue order. */
  rows: WorkQueueRow[];
  /** Each machine's working count and room, by device id. */
  machines: Map<string, import("@codecast/convex/convex/workQueue").QueueMachine>;
  onMove: (id: string, beforeId: string | null) => void;
  /** Resolves to the name of the machine it started on (null: its normal route). */
  onStartNow: (id: string) => Promise<string | null>;
};

export type ResourceMonitorProps = {
  machines: ResourceMachine[];
  sessions: ResourceSession[];
  /** False while the feed has never answered and the cache is empty. */
  ready: boolean;
  now: number;
  plans?: OffloadPlan[];
  plansPending?: boolean;
  runs?: OffloadRun[];
  actions?: ResourceActions;
  /** Says why actions are off, e.g. "Preview data: nothing here acts on a machine". */
  actionsDisabledReason?: string;
  /** A standing banner naming the data as sample data (the preview sets it). */
  sampleNotice?: string;
  /** A machine whose offload review opens on arrival (a notification's link). */
  openOffload?: string;
  loadByConversation?: (sourceId: string) => ReadonlyMap<string, number>;
  renderMigration?: (sourceId: string, initialPercent: number) => import("react").ReactNode;
  /** The work queue, while the work_queue feature is on (components/resources/WorkQueue). */
  queue?: WorkQueueView;
  /** Open on all machines, at the queue (a card's "Waiting to start · Nth" links to /resources#queue). */
  openQueue?: boolean;
};
