// The server halves of the store's code change actions (docs/architecture/changes.md CH16), spread into dispatch.ts. Each
// takes the change by its row id or `chg-N`, and refuses one the caller may not read as not found.
import type { Id } from "../_generated/dataModel";
import { publicChangeWords } from "@codecast/shared/contracts/codeChange";
import { requireChange } from "./codeChangeRead";
import { dropByPerson, editWords, setTask } from "./codeChangeWrite";
import { claimShareToken } from "./shareToken";
import { requireTaskByRef } from "./taskGraph";
import { policyWorkspaceOf, requireTeamPolicyAllows } from "./teamPolicyGuard";

type Ctx = { db: any; scheduler?: any; runMutation?: any };

export const CODE_CHANGE_SIDE_EFFECTS: Record<string, (ctx: Ctx, userId: Id<"users">, args: any) => Promise<any>> = {
  updateCodeChange: async (ctx, userId, [id, words]: [string, { title?: string; summary?: string }]) => {
    const change = await requireChange(ctx, userId, id);
    await editWords(ctx, change, words ?? {});
  },
  linkCodeChangeTask: async (ctx, userId, [id, task]: [string, string | null]) => {
    const change = await requireChange(ctx, userId, id);
    await setTask(ctx, change, task ? await requireTaskByRef(ctx as any, userId, task) : null);
  },
  dropCodeChange: async (ctx, userId, [id, note]: [string, string?]) => dropByPerson(ctx, userId, await requireChange(ctx, userId, id), note),
  shareCodeChange: async (ctx, userId, [id, token]: [string, string | null]) => {
    const change = await requireChange(ctx, userId, id);
    // The link it has, pressed again: the person confirmed the words it has by now.
    if (token && token === change.share_token) {
      await requireTeamPolicyAllows(ctx as any, { workspace: policyWorkspaceOf("code_changes", change) }, "public_sharing_disabled");
      return void (await ctx.db.patch(change._id, { shared_words: publicChangeWords(change) }));
    }
    await claimShareToken(ctx as any, "code_changes", change, token ?? null, userId);
  },
};
