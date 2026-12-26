// `cast task shepherd <task> on|off|status|tell`: a session that asked a question on a task and ended its turn hears the
// answer when it comes (docs/architecture/task-shepherd.md). The line it prints is the one the web task page shows.

import type { Command } from "commander";
import { c, fmt } from "./colors.js";
import type { GraphDeps } from "./taskGraphCommands.js";

export type ShepherdAction = "on" | "off" | "status" | "tell";

/** What the server sends of one task's shepherd (convex/taskShepherd.ts LinePayload). A teammate who cannot open the session gets `enabled` alone. */
export type ShepherdLine = {
  enabled: boolean;
  mine?: boolean;
  off_reason?: string;
  state?: "off" | "idle" | "waiting" | "sent" | "told" | "limited" | "paused";
  waiting?: number;
  limited_until?: number;
  per_hour?: number;
  last_wake_at?: number;
  wake_count?: number;
  kept?: Array<{ who?: string; where: string; what: string }>;
  session?: { id: string; short_id?: string; title?: string };
};

const OFF_WORDS: Record<string, string> = {
  person: "turned off",
  done: "released because the task is done",
  dropped: "released because the task was dropped",
  killed: "off because its session was killed",
  stopped: "off because its trigger was stopped",
  session: "off because its session is gone",
  access: "off because the session's owner can no longer open the task",
};

const PROVIDERS: Record<string, string> = { github: "GitHub", linear: "Linear", kaneo: "Kaneo" };

/** What is kept, short: "1 kept: mia, Linear". Who and where, never the words. */
export function keptWords(kept: ShepherdLine["kept"]): string {
  if (!kept?.length) return "";
  const names = kept.slice(0, 3).map((k) => [k.who, PROVIDERS[k.where] ?? k.where].filter(Boolean).join(", "));
  return `${kept.length} kept: ${names.join("; ")}${kept.length > 3 ? ` and ${kept.length - 3} more` : ""}`;
}

const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The line as words, one per fact. Pure. */
export function shepherdWords(shortId: string, line: ShepherdLine | null | undefined, now = Date.now()): string[] {
  if (!line) return [`${shortId} is not shepherded`];
  if (!line.enabled) return [`${shortId} is not shepherded${line.off_reason ? ` (${OFF_WORDS[line.off_reason] ?? line.off_reason})` : ""}`];
  if (!line.state) return [`${shortId} is shepherded by a session you cannot open`];
  const who = line.session ? `session ${line.session.short_id ?? line.session.id}${line.session.title ? ` "${line.session.title}"` : ""}` : "a session";
  const lines = [`${shortId} is shepherded by ${who}${line.mine === false ? " (turned on by a teammate)" : ""}`];
  const waiting = line.waiting ?? 0;
  switch (line.state) {
    case "idle": lines.push("  nothing waits for it"); break;
    case "waiting": lines.push(`  ${waiting} thing${waiting === 1 ? "" : "s"} wait${waiting === 1 ? "s" : ""} for the next message`); break;
    case "sent": lines.push("  a message is out and no run has read it yet"); break;
    case "told": lines.push("  its last message was read"); break;
    case "paused": lines.push(`  its trigger is paused: ${waiting} thing${waiting === 1 ? "" : "s"} kept until it resumes`); break;
    case "limited":
      lines.push(`  held: it already woke ${line.per_hour ?? 6} times this hour, the next message goes at ${line.limited_until ? clock(line.limited_until) : "the end of the hour"} with ${waiting} waiting`);
      break;
    case "off": break;
  }
  if (line.wake_count) lines.push(`  woke ${line.wake_count} time${line.wake_count === 1 ? "" : "s"}${line.last_wake_at ? `, last at ${clock(line.last_wake_at)}` : ""}`);
  if (line.kept?.length) lines.push(`  ${keptWords(line.kept)}${line.mine === false ? "" : fmt.muted(`  (it goes out with the next message, or now with: cast task shepherd ${shortId} tell)`)}`);
  if (line.state !== "limited" && line.per_hour) lines.push(fmt.muted(`  at most ${line.per_hour} messages an hour, so a chatty issue cannot keep the session running`));
  return lines;
}

/** A server without the route answers 404: say so, instead of a status line. */
export const NO_ROUTE_TEXT = "the server does not know task shepherd yet, so nothing was changed. Update the server and run this again";

export function registerTaskShepherdCommand(work: Command, deps: GraphDeps): void {
  work
    .command("shepherd")
    .description("Have a session hear the answer on a task: it wakes when a person comments, the task is reopened or reassigned, its title or description changes, or its last blocker finishes")
    .argument("<task>", "Task short ID")
    .argument("<action>", "on, off, status or tell (send what was kept now)")
    .option("--for <session>", "The session that shepherds it (default: this one)")
    .option("--json", "Output the answer as JSON")
    .action(async (shortId: string, action: string, options: { for?: string; json?: boolean }) => {
      if (action !== "on" && action !== "off" && action !== "status" && action !== "tell") {
        console.error(`Say on, off, status or tell, not "${action}"`);
        process.exit(1);
      }
      const session = options.for ?? deps.sessionId() ?? undefined;
      if (action === "on" && !session) {
        console.error("Name the session with --for <session>: this terminal is not in one");
        process.exit(1);
      }
      let answer: { task: { short_id: string; title: string } | null; shepherd: ShepherdLine | null };
      try {
        answer = await deps.cliPost("/cli/work/shepherd", { short_id: shortId, action, ...(action === "on" ? { session } : {}) }, { throwOnError: true });
      } catch (error) {
        const status = (error as { status?: number })?.status;
        console.error(status === 404 ? NO_ROUTE_TEXT : `Error: ${String((error as Error)?.message ?? error)}`);
        process.exit(1);
      }
      if (!answer?.task) {
        console.error(`Task not found: ${shortId}`);
        process.exit(1);
      }
      if (options.json) return deps.printJson(answer);
      const [first, ...rest] = shepherdWords(answer.task.short_id, answer.shepherd);
      console.log(`${action === "status" ? "" : `${c.green}ok${c.reset} `}${first}`);
      for (const line of rest) console.log(line);
    });
}
