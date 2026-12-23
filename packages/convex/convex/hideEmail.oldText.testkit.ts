// Text written before a person hid her address, kept as it was stored: a task comment, a project update with a comment on it
// and the lines of a plan, each under her full address, the part before the @ and a name she chose. The task comment and the
// update carry her user id, a plan line carries none. A testkit (two dots), so the Convex bundler does not deploy it.
import { MIA } from "./hideEmail.testkit";

export const OLD_AUTHORS = [MIA, "mia.cole", "Mia"] as const;

type World = { t: { run: <T>(f: (ctx: any) => Promise<T>) => Promise<T> }; mia: any; team: any };

/** The rows go onto the sweep's own task, project and plan (`ids`), so every query that returns one of them returns these too. */
export async function seedOldText(w: World, ids: Record<string, any>) {
  await w.t.run(async (ctx: any) => {
    const at = Date.now() - 10_000;
    for (const [i, author] of OLD_AUTHORS.entries()) {
      if (ids.tasks) await ctx.db.insert("task_comments", { task_id: ids.tasks, author, author_user_id: w.mia, text: `old comment ${i}`, comment_type: "note", created_at: at + i });
      if (ids.tasks && ids.conversations) await ctx.db.insert("task_comments", { task_id: ids.tasks, author, conversation_id: ids.conversations, text: `old session comment ${i}`, comment_type: "note", created_at: at + i });
      if (ids.projects) {
        const update = await ctx.db.insert("project_updates", { project_id: ids.projects, user_id: w.mia, author, author_user_id: w.mia, author_kind: "user", kind: "update", title: `old update ${i}`, body: `old update body ${i}`, created_at: at + i, updated_at: at + i });
        await ctx.db.insert("project_update_comments", { update_id: update, project_id: ids.projects, author, author_user_id: w.mia, author_kind: "user", text: `old reply ${i}`, created_at: at + i });
        if (ids.conversations) {
          await ctx.db.insert("project_updates", { project_id: ids.projects, user_id: w.mia, author, author_kind: "agent", conversation_id: ids.conversations, kind: "digest", title: `old digest ${i}`, body: `old digest body ${i}`, created_at: at + i, updated_at: at + i });
          await ctx.db.insert("project_update_comments", { update_id: update, project_id: ids.projects, author, author_kind: "agent", conversation_id: ids.conversations, text: `old session reply ${i}`, created_at: at + i });
        }
      }
    }
    if (ids.plans) {
      const plan = await ctx.db.get(ids.plans);
      await ctx.db.patch(ids.plans, { entries: [...(plan.entries ?? []), ...OLD_AUTHORS.map((author, i) => ({ type: "note", timestamp: at + i, content: `old line ${i}`, author }))] });
    }
  });
}
