// The `cast` command a station runs to say something on work named by one id, its own or another run's: a change
// (chg-N) hears it through `cast flow note`, a task (ct-N) as a comment.
import { changeRefOf } from "@codecast/shared/contracts/codeChange";

/** The id a station's run goes by, from its environment (lineCommandEnv): its change, else its task. */
export const stationRef = (env: Record<string, string | undefined> = process.env): string | undefined => env.change_id || env.task_id || undefined;

/** The run that speaks when a station names `ref`: its own, for the change it carries. Another change's note is no word of this run's. */
export const runSpeakingOn = (ref: string, env: Record<string, string | undefined> = process.env): string | undefined =>
  env.run_id && env.change_id && changeRefOf(ref) === changeRefOf(env.change_id) ? env.run_id : undefined;

export function noteCommand(ref: string, text: string, kind: string, env: Record<string, string | undefined> = process.env): string[] {
  if (!changeRefOf(ref)) return ["task", "comment", ref, text, "-t", kind];
  const run = runSpeakingOn(ref, env);
  return ["flow", "note", text, "--on", ref, "-t", kind, ...(run ? ["--run", run] : [])];
}
