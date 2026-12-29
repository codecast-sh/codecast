import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { publicPersonName, spellsAddress } from "./personNaming";

export const peopleKey = (ids: readonly Id<"users">[]) => [...new Set(ids)].sort().join(",");

// Briefs live in transcripts. Use only public names, even for the person running the CLI.
export async function cardRecipients(ctx: Pick<QueryCtx, "db">, row: Doc<"session_decisions">): Promise<string> {
  const person = async (id: Id<"users">) => {
    const user = await ctx.db.get(id);
    const name = publicPersonName(user);
    const team = row.team_id;
    const membership = team && await ctx.db.query("team_memberships")
      .withIndex("by_user_team", q => q.eq("user_id", id).eq("team_id", team)).first();
    const title = membership?.title?.trim();
    const label = name && name !== id && !spellsAddress(user, name) ? name : "name unavailable";
    return title && !spellsAddress(user, title) ? `${label} (${title})` : label;
  };
  const ids = row.asked_user_ids ?? [row.user_id];
  const names = await Promise.all(ids.map(person));
  let text = names.join(", ") || "no people named";
  if (row.covering_for && names.length) {
    const away = names[ids.indexOf(row.covering_for)] ?? await person(row.covering_for);
    text += `. ${names[0]} covers for ${away}`;
  }
  if (row.holder?.kind === "role") {
    const role = await ctx.db.get(row.holder.id as Id<"org_roles">);
    text += `. Held by ${role?.name && !spellsAddress(null, role.name) ? role.name : "an unnamed role"}`;
  }
  return text.replace(/\s+/g, " ").trim();
}
