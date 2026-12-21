// Pure text helpers for session titles, kept out of titleGeneration.ts so the
// modules that parse or filter titles do not load the title pipeline.
import { parseWorkflowHarnessFrame } from "@codecast/shared/contracts";

// User rows that are real prompts but carry no topic signal — interruption
// markers, bare image sends, background-task callbacks, import notices, fork
// scaffolding, and a workflow subagent's relay of the request that started
// the run (every agent in the run carries the same one; its own computed task
// follows). They'd waste spine slots and anchor the model on noise.
export function isLowSignalPrompt(content: string): boolean {
  const t = content.trimStart();
  return (
    parseWorkflowHarnessFrame(t)?.kind === "user request" ||
    t.startsWith("[Request interrupted") ||
    t.startsWith("<task-notification>") ||
    t.startsWith("<fork-boilerplate>") ||
    t.startsWith("[Codecast import]") ||
    /^\[image\]$/i.test(t.trim())
  );
}

// Pull the {"title", "subtitle"} object out of a model response. The model
// occasionally wraps the JSON in a fence or a preamble (or answers the
// conversation instead) — take the outermost brace span and parse that. A null
// here means skip the update; raw text must never become a title.
export function extractTitleJson(
  text: string,
): { title?: string; subtitle?: string; short_title?: string } | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(text.slice(start, end + 1));
    if (typeof parsed !== "object" || parsed === null) return null;
    return {
      title: typeof parsed.title === "string" ? parsed.title : undefined,
      subtitle: typeof parsed.subtitle === "string" ? parsed.subtitle : undefined,
      short_title: typeof parsed.short_title === "string" ? parsed.short_title : undefined,
    };
  } catch {
    return null;
  }
}
