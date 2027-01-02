// What the trigger form sends for a trigger's prompt, title, mode, agent and
// checkout. A new trigger states them all. An edit sends only what the person
// changed from the form's own starting values: the form shows any stored agent
// it does not offer (grok, gemini, an unset one) as claude, so restating every
// field turned a schedule-only save into an agent change, and changing what a
// trigger runs is for the account that runs it alone (convex agentTasks
// assertMayRewrite), so a teammate's save was refused for a field never touched.
import { HOSTED_AGENT_TYPE } from "@codecast/shared/contracts/assistant";
import { triggerClientOf } from "@codecast/shared/contracts/triggerAgent";

export type TriggerRunValues = { prompt: string; title: string; mode: "propose" | "apply"; agent: string; project: string };

/** A stored trigger as the form shows it: the starting values an edit is
 *  compared against. A new trigger starts in apply mode on claude. */
export function runValuesOf(t: { prompt?: string; title?: string; mode?: string; agent_type?: string; project_path?: string } | undefined): TriggerRunValues {
  if (!t) return { prompt: "", title: "", mode: "apply", agent: "claude", project: "" };
  return { prompt: t.prompt ?? "", title: t.title ?? "", mode: t.mode === "apply" ? "apply" : "propose", agent: triggerClientOf(t.agent_type) ?? "claude", project: t.project_path ?? "" };
}

/** What a copy keeps of the trigger it was made from, as the original stores it. */
export type CopiedRun = { agent_type?: string; agent_definition?: string };

export function triggerFormFields(init: TriggerRunValues, now: TriggerRunValues, opts: { isEdit: boolean; hosted: boolean; copied?: CopiedRun }): Record<string, any> {
  const prompt = now.prompt.trim();
  const title = now.title.trim() || undefined;
  const project = now.project.trim();
  if (!opts.isEdit) {
    // A copy runs as the definition its original does, which may be what makes it read-only. The agent the definition picks
    // stays the definition's to pick, unless the person chose another.
    const agent_definition = opts.hosted ? undefined : opts.copied?.agent_definition;
    const agent_type = opts.hosted ? HOSTED_AGENT_TYPE : agent_definition && !opts.copied?.agent_type && now.agent === init.agent ? undefined : now.agent;
    return { prompt, title, mode: now.mode, ...(agent_type ? { agent_type } : {}), ...(agent_definition ? { agent_definition } : {}), ...(opts.hosted ? {} : { project_path: project || undefined }) };
  }
  const out: Record<string, any> = {};
  if (prompt !== init.prompt.trim()) out.prompt = prompt;
  if (now.title.trim() !== init.title.trim()) out.title = title;
  if (now.mode !== init.mode) out.mode = now.mode;
  if (!opts.hosted && now.agent !== init.agent) out.agent_type = now.agent;
  if (!opts.hosted && project !== init.project.trim()) out.project_path = project;
  return out;
}
