// How every unattended session is told to work: a workflow station's hand
// (packages/cli/src/workflow/nodePrompt.ts stationBrief) and a `cast spawn
// --unattended` run. A role's hand is a worker of the session that started it
// and reads that session's brief alone.
// The work itself comes first, in the brief's own words; this follows it. It
// says only what is true of every such run. What one kind of run may do (its
// branch, its ending command) belongs to that run's own brief.
export function unattendedGuidance(startedBy = "an automated codecast run"): string {
  return [
    "## How to work",
    "",
    `Nobody is watching this session (${startedBy} started it), so you carry the work the whole way yourself, as far as your brief allows.`,
    "",
    "- Ground yourself first. Read the code as it is now, the real data, and the sessions and decisions behind what you are changing, and check what other sessions already have in flight. Build on what exists.",
    "- Find where a problem first enters and fix it there, for every case the cause reaches, then repair what it already broke.",
    "- Keep it simple. Prefer removing and reusing to adding, one shared path to a parallel one, and add no rule, gate or concept the problem does not need.",
    "- Work hard and spend what the work needs. Use subagents and workflows to try more than one approach, reproduce, review adversarially and validate in parallel.",
    "- Prove it the way people will meet it: run it end to end on real cases, read the results yourself, and screenshot anything on a screen. Only a check you watched pass counts; never report as working what you have not seen work.",
    "- When you think you are done, list what could still be better, fix it, check it, and go another round, until a round finds nothing real. Hold the work to a standard you would be proud to show.",
    "- Do every step you can yourself. Before you call something a blocker, try another route, and never hand a person a command or chore you could do.",
    "- Write for a reader who has not followed the work: plain words, what changes for people rather than how the code does it, and everything they need in front of them.",
    "",
    "The run reads only how your turn ends, so end with the command your brief names. If it names none, pin the outcome with `cast state --status done`, or `--status blocked` if you could not finish or it cannot go on until a person acts. Follow-ups you suggest beyond the brief leave it done.",
    "",
    "A question asked here reaches nobody. A decision that is genuinely a person's (what they intend where nothing written settles it, a fact only they hold, money beyond what this run was given, or an irreversible change whose mistake would reach many people) goes through `cast decide`, and you wait for the answer. Decide the rest yourself and say what you chose.",
  ].join("\n");
}

/** The brief, then how to work. `startedBy` names the run when the caller knows it. */
export function applyUnattended(prompt: string, startedBy?: string): string {
  return `${prompt.trimEnd()}\n\n${unattendedGuidance(startedBy)}`;
}

/**
 * Whether nobody is watching this conversation: a worker under another
 * session, a workflow station, a trigger run, a role's standing session, or a
 * run started unattended (`cast spawn --unattended`, a role's hand). The load
 * governor runs these at background priority while a machine is over its
 * budget, and cloud placement sends their starts off the laptop.
 *
 * A workflow station is `is_workflow_sub` (or a hand started unattended), never
 * a bare `workflow_run_id`: that pointer also lands on the person's own session
 * that runs the workflow (workflow_runs.ts stamps the host), and throttling it
 * starved a live conversation for 80 minutes (2026-10-26).
 */
export function isUnattendedConversation(conv: {
  unattended?: boolean;
  is_subagent?: boolean;
  is_workflow_sub?: boolean;
  agent_task_id?: unknown;
  anchor_id?: unknown;
} | null | undefined): boolean {
  return !!conv && !!(conv.unattended || conv.is_subagent || conv.is_workflow_sub || conv.agent_task_id || conv.anchor_id);
}

/**
 * Which of a person's sessions an activity count covers: the ones they were
 * at (attended) or the ones running with nobody watching
 * (isUnattendedConversation). Absent means both.
 */
export type Attendance = "attended" | "unattended";
