import type { Id } from "../_generated/dataModel";

/**
 * Why a handle cannot take a task. It names the task's own team, which can
 * differ from the team the caller's session sits in: "this workspace" sent
 * agents to `cast role ls`, which lists their own team, where the handle did
 * exist, and they stored a bare name no roster resolves instead.
 */
export async function nobodyAnswersMessage(ctx: { db: { get: (id: any) => Promise<any> } }, handle: string, teamId: Id<"teams"> | undefined): Promise<string> {
  const team = teamId ? await ctx.db.get(teamId) : null;
  if (!team) return `Nobody answers to @${handle} in this task's personal workspace: a personal task takes a teammate or one of your own roles. Run cast role ls to see your roles.`;
  const name = String(team.name ?? teamId);
  return `Nobody answers to @${handle} in ${name}, the team this task belongs to: no teammate and no live role there has that handle. Run cast role ls --team "${name}" to see its roles.`;
}
