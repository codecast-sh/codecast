// A role's charter has one home: its charter doc once the role is provisioned,
// and the row's `charter` before that (the text provisioning seeds the doc
// with). The doc is a heading naming the role, the charter itself, then the
// sections the role's shape writes ("## Area"). The lead reads the doc, so the
// charter is that middle part: an edit is matched and capped against it, and
// lands in it.
//
// The row keeps `charter` as a copy of that text, written in the same
// mutation as every doc write, for the readers that cannot read a doc: the org
// log records org_roles.charter, and undo restores a charter by writing the
// recorded text back through the role's update, which compares the copy to
// see whether the charter moved since. Roster reads of many roles at once read
// the copy too.
import { resetDocSync } from "./docCollab";

export const charterHeading = (r: { name: string; handle: string }) => `# Charter: ${r.name} (@${r.handle})`;

/** A charter doc in its parts: the opening `# ` heading when there is one, the
 *  charter (everything before the first `## ` section), and the sections. */
export function splitCharterDoc(content: string): { heading: string | null; body: string; sections: string } {
  const text = content.replace(/\r\n/g, "\n");
  const [first, ...rest] = text.split("\n");
  const heading = /^# /.test(first ?? "") ? first : null;
  const after = heading ? rest.join("\n") : text;
  const at = after.search(/^## /m);
  return { heading, body: (at < 0 ? after : after.slice(0, at)).trim(), sections: at < 0 ? "" : after.slice(at).trimStart() };
}

/** The doc with its charter replaced, heading and sections kept. */
export function withCharterBody(content: string, body: string): string {
  const { heading, sections } = splitCharterDoc(content);
  return [...(heading ? [heading, ""] : []), body.trim(), ...(sections ? ["", sections] : [])].join("\n");
}

const charterDocOf = async (ctx: { db: any }, role: any) => (role.charter_doc_id ? await ctx.db.get(role.charter_doc_id) : null);

/** The charter as the role's lead reads it. */
export async function roleCharterText(ctx: { db: any }, role: any): Promise<string> {
  const doc = await charterDocOf(ctx, role);
  return doc ? splitCharterDoc(doc.content ?? "").body : (role.charter ?? "").trim();
}

/** Write `charter` into the role's doc, and the editor's copy of it. False when the role has no doc yet. */
export async function writeCharterDoc(ctx: { db: any }, role: any, charter: string, now = Date.now()): Promise<boolean> {
  const doc = await charterDocOf(ctx, role);
  if (!doc) return false;
  const content = withCharterBody(doc.content ?? "", charter);
  if (content === doc.content) return true;
  await ctx.db.patch(doc._id, { content, updated_at: now });
  await resetDocSync(ctx, String(doc._id), content);
  return true;
}
