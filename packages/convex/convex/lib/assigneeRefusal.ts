import type { Id } from "../_generated/dataModel";

/**
 * Why nobody answers to a handle where it was looked up: the team the task or
 * list is in, which can differ from the team the caller's session sits in.
 * "this workspace" sent agents to `cast role ls`, which lists their own team,
 * where the handle did exist, and they stored a bare name no roster resolves.
 */
export async function nobodyAnswersMessage(ctx: { db: { get: (id: any) => Promise<any> } }, handle: string, teamId: Id<"teams"> | undefined): Promise<string> {
  const team = teamId ? await ctx.db.get(teamId) : null;
  if (!team) return `Nobody answers to @${handle} in your personal workspace: only you and your own roles answer there.`;
  const name = String(team.name ?? teamId);
  return `Nobody answers to @${handle} in the ${name} team: no teammate and no live role there has that handle. Run cast role ls --team "${name}" to see its roles.`;
}
