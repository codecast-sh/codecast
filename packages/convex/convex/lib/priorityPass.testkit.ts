// The priority pass's test fixtures (lib/priorityPass.test.ts): a pass input
// with its sessions and priorities, proposals, and the order a plan leaves.
import type { PriorityPassOutput, PriorityProposal, PriorityStep } from "@codecast/shared/contracts/priorities";
import { effectivePriorityOrder } from "@codecast/shared/contracts/priorities";
import type { mergePriorities, PassPriority, PassSession, PriorityPassInput } from "./priorityPass";

export const NOW = Date.UTC(2026, 10, 24, 15);
export const H = 3_600_000;

export const session = (id: string, over: Partial<PassSession> = {}): PassSession => ({
  id,
  kind: "session",
  title: `Session ${id}`,
  first_prompt: "make the grader trustworthy",
  pin: { text: "Grader faults at 14%", status: "working" },
  idle_summary: null,
  last_active: NOW - H,
  tasks: [],
  prs: [],
  pin_events: [],
  typed: [],
  ...over,
});

export const step = (key: string, over: Partial<PriorityStep> = {}): PriorityStep => ({ key, title: `Step ${key}`, tier: "critical", tier_set_by: "pass", refs: [], done: false, ...over });

export const priority = (short_id: string, over: Partial<PassPriority> = {}): PassPriority => ({
  short_id,
  title: `Priority ${short_id}`,
  summary: "moving",
  status: "active",
  person_pos: null,
  ai_rank: null,
  serves: null,
  steps: [],
  last_active_at: NOW - 48 * H,
  sessions: [],
  ...over,
});

export const held = (id: string, step_key: string | null = null, last_active = NOW - 48 * H) => ({ id, title: id, step_key, last_active });

export const input = (over: Partial<PriorityPassInput> = {}): PriorityPassInput => ({
  person: "Jason",
  workspace: "Union",
  now: NOW,
  window_start: NOW - 3 * H,
  priorities: [],
  initiatives: [{ short_id: "in-5", title: "Trusted evals" }],
  step_tasks: [],
  sessions: [session("a"), session("b")],
  calls: [],
  ...over,
});

export const proposal = (over: Partial<PriorityProposal> = {}): PriorityProposal => ({ title: "Trusted evals", summary: "grader at 14%", status: "active", serves: null, rank: 1, steps: [], sessions: [], ...over });
export const out = (priorities: PriorityProposal[], unassigned: PriorityPassOutput["unassigned"] = []): PriorityPassOutput => ({ priorities, unassigned });

/** The order a plan leaves: the input's priorities with their patches, and the creates (under their refs), in effective order. */
export const orderAfter = (inp: PriorityPassInput, plan: ReturnType<typeof mergePriorities>): string[] => effectivePriorityOrder([
  ...inp.priorities.map((p) => ({ ...p, ...plan.updates.find((u) => u.short_id === p.short_id)?.patch })),
  ...plan.creates.map((c) => ({ ...c, short_id: c.ref, person_pos: null })),
]).map((p) => p.short_id);
