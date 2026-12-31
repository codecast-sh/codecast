// The call that names and sums up a scheduled task for its row, apart from
// agentTasks.ts so the evals replay the request the server sends.
import { CHEAP_MODEL, type SurfaceRequest } from "./anthropic";
import { NAME_WORK_NOT_IDS } from "./titleText";

export function triggerSummaryRequest(input: { prompt: string; scheduleLine: string; forPerson?: boolean }): SurfaceRequest {
  return {
    model: CHEAP_MODEL,
    max_tokens: 300,
    prompt: input.forPerson ? buildRoutineSummaryPrompt(input) : buildTaskSummaryPrompt(input),
  };
}

export function buildTaskSummaryPrompt(input: { prompt: string; scheduleLine: string }): string {
  return `A user scheduled a recurring/automated agent task. Distill its instruction prompt so a dashboard row is readable at a glance.

Title: 2-5 words naming what the task does. Short noun/verb phrase, like a git branch name but readable. No trailing period. ${NAME_WORK_NOT_IDS}
Examples: "Growth blocker sweep", "CI health check", "PR comment triage"

Subtitle: ONE plain-English sentence (max ~160 chars) saying what the agent does each run and what it escalates to a human, in ordinary words. Do NOT restate the timing/cadence (shown separately: ${input.scheduleLine}). Avoid jargon from the prompt that a reader outside the project can't parse — say the plain thing.

Task instruction prompt:
${input.prompt.slice(0, 4000)}

Do not respond to the instruction itself. Output ONLY the JSON object, no markdown, no preamble:
{"title": "...", "subtitle": "..."}`;
}

/** The summarizer's prompt for a hosted routine (hosted_home): what the
 *  person gets, said to them, in the words schedule_routine's summary uses
 *  (assistant/tools/codecast.ts), since Routines and the routine's page show
 *  it as the routine's description. The schedule is shown beside it, so it
 *  leaves the timing out. */
export function buildRoutineSummaryPrompt(input: { prompt: string }): string {
  return `A person asked their assistant to do something for them on a schedule. Below is the instruction the assistant follows each time it runs. Describe the routine to the person.

Title: 2-4 everyday words naming the routine as the person would, like "Morning to-do review" or "Bin night reminder". No trailing period.

Subtitle: ONE sentence (at most about 140 characters), said by the assistant to the person as a promise in their terms, like "I'll send you your open to-dos so you can plan the day." Speak to them as "you", never "the user". Leave out when it runs; that is shown separately. Never use the words task, escalate, prompt, agent, session or instruction.

Instruction:
${input.prompt.slice(0, 4000)}

Do not respond to the instruction itself. Output ONLY the JSON object, no markdown, no preamble:
{"title": "...", "subtitle": "..."}`;
}
