import { claudeProfileOf, useSessionClaudeProfile, type ClaudeProfileRow } from "../hooks/useSessionClaudeProfile";
import type { SessionClaudeProfile } from "@codecast/shared/contracts/claudeProfileSession";
import { formatModel } from "../lib/conversationProcessor";

/** A session's model as a surface names it. A profile session's model also has
 *  the display name its profile lists ("kimi-k3 Kimi K3"); where `compact`, a
 *  narrow list badge, the display name stands in for the id and the hover has
 *  both. A session with no profile is formatModel, as ever, with no store read. */
export function SessionModelText({ row, model, compact = false, profile }: { row: ClaudeProfileRow; model: string; compact?: boolean; profile?: SessionClaudeProfile | null }) {
  // A profile handed down names the model it was looked up for: the text shows `model`, so another id gets no name.
  if (profile !== undefined) return <ModelWords agentType={row.agent_type} model={model} name={profile?.modelId === model ? profile.modelName : null} compact={compact} />;
  if (!claudeProfileOf(row)) return <>{formatModel(model, row.agent_type ?? undefined)}</>;
  return <ProfiledModelText row={row} model={model} compact={compact} />;
}

function ProfiledModelText({ row, model, compact }: { row: ClaudeProfileRow; model: string; compact: boolean }) {
  const name = useSessionClaudeProfile({ ...row, claude_profile_model: model })?.modelName ?? null;
  return <ModelWords agentType={row.agent_type} model={model} name={name} compact={compact} />;
}

function ModelWords({ agentType, model, name, compact }: { agentType?: string | null; model: string; name: string | null; compact: boolean }) {
  if (!name) return <>{formatModel(model, agentType ?? undefined)}</>;
  if (compact) return <span title={`${model} · ${name}`}>{name}</span>;
  return <>{formatModel(model, agentType ?? undefined)} <span className="text-sol-text-dim">{name}</span></>;
}

/** The same words as a plain string, for a tooltip. */
export function profileModelTitle(model: string, modelName: string | null | undefined): string {
  return modelName ? `${model} · ${modelName}` : model;
}
