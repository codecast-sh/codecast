// What a message a machine sent (another session, a trigger, a workflow, codecast
// itself) reads as before it is opened. The server writes it with the cheap model
// (convex/messageGists.ts); until that answer arrives, and wherever it cannot,
// the row shows the message's own words: all of a short one, the first
// sentence of a long one.
import { parseWorkflowHarnessFrame } from "./machineMessages";
import { plainAgentLine } from "./plainText";
import { parseScheduledTask } from "./roleCard";
import { withoutStashedRunNote } from "./triggerLifecycle";

/** The most words a summary may run to: under two lines of the row. The evals hold it. */
export const GIST_MAX_WORDS = 21;
/** What the prompt asks for. The model often runs half over what it is asked. */
export const GIST_WORDS = 10;
/** A line and a half of the row in characters, for a message shown in its own words. */
export const GIST_CHARS = 130;
/** Raised when summaries are to be written afresh: one kept under another version is replaced the next time its row is read. */
export const GIST_VERSION = 2;

/** What was sent, out of the envelope it arrived in and without the text codecast adds for the agent: what a summary is written from. */
export function gistSource(content: string): string {
  const text = content.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
  const frame = parseScheduledTask(text);
  if (frame) return withoutStashedRunNote(frame.body);
  const workflow = parseWorkflowHarnessFrame(text);
  if (workflow) return workflow.body;
  // The prompt a trigger's spawned run opens with ends at its run instructions.
  const instructions = text.lastIndexOf("\n---\nInstructions:");
  const own = instructions > 0 ? text.slice(0, instructions) : text;
  return (own.match(/^<([a-z]+-message)\b[^>]*>([\s\S]*?)(?:<\/\1>\s*)?$/)?.[2] ?? own).trim();
}

/** The message in its own words, as plain text: whole when it fits the row, else its first sentence. */
export function gistFallback(body: string): string {
  const plain = plainAgentLine(body);
  if (plain.length <= GIST_CHARS) return plain;
  const sentence = plain.match(/^.{12,}?[.!?:](?=\s|$)/)?.[0] ?? plain;
  const line = sentence.replace(/:$/, "");
  if (line.length <= GIST_CHARS) return line;
  const cut = line.slice(0, GIST_CHARS);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), GIST_CHARS - 20)).trimEnd()}…`;
}

/** Whether a body says more than the row can: a short one is shown whole. */
export function needsGist(body: string): boolean {
  return plainAgentLine(body).length > GIST_CHARS;
}
