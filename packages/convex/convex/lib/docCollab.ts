// The collaborative editor's copy of a doc. A doc's text lives twice: the
// `docs` row's markdown, and the editor's snapshot plus deltas, which an open
// tab syncs from and writes back over the row. A server write to a doc's
// content therefore resets the snapshot to that content, or the next editor
// save puts the old text back.
import { draftTextNodes } from "@codecast/shared/docs";
import { packSnapshotContent } from "./docSnapshot";

type DocNode = { type: string; attrs?: Record<string, any>; content?: DocNode[]; text?: string };

export function markdownToDoc(text: string): DocNode {
  const lines = text.split("\n");
  const content: DocNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (line.startsWith("```")) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const node: DocNode = { type: "codeBlock" };
      if (lang) node.attrs = { language: lang };
      if (codeLines.length > 0) node.content = [{ type: "text", text: codeLines.join("\n") }];
      content.push(node);
      continue;
    }

    if (/^---+$/.test(line.trim())) { content.push({ type: "horizontalRule" }); i++; continue; }

    const hm = line.match(/^(#{1,3})\s+(.+)/);
    if (hm) {
      content.push({ type: "heading", attrs: { level: hm[1].length }, content: draftTextNodes(hm[2]) });
      i++;
      continue;
    }

    if (line.startsWith("> ")) {
      const ql: string[] = [];
      while (i < lines.length && lines[i].startsWith("> ")) { ql.push(lines[i].slice(2)); i++; }
      content.push({ type: "blockquote", content: [{ type: "paragraph", content: draftTextNodes(ql.join("\n")) }] });
      continue;
    }

    if (/^[-*]\s/.test(line)) {
      const items: DocNode[] = [];
      while (i < lines.length && /^[-*]\s/.test(lines[i])) {
        items.push({ type: "listItem", content: [{ type: "paragraph", content: draftTextNodes(lines[i].replace(/^[-*]\s/, "")) }] });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    if (line.trim() === "") { i++; continue; }

    const paraLines: string[] = [];
    while (i < lines.length && lines[i].trim() !== "" &&
           !lines[i].startsWith("#") && !lines[i].startsWith("```") &&
           !lines[i].startsWith("> ") && !/^[-*]\s/.test(lines[i]) &&
           !/^---+$/.test(lines[i].trim())) {
      paraLines.push(lines[i]);
      i++;
    }
    const pc: DocNode[] = [];
    paraLines.forEach((pl, idx) => {
      if (idx > 0) pc.push({ type: "hardBreak" });
      // Drafting spans (@codecast/shared/docs drafting) open as live editor marks.
      pc.push(...draftTextNodes(pl));
    });
    if (pc.length > 0) content.push({ type: "paragraph", content: pc });
  }

  if (content.length === 0) content.push({ type: "paragraph" });
  return { type: "doc", content };
}

/** Point the editor at `content`: deltas dropped, the snapshot rewritten at a
 *  version past every one an open tab can hold. */
export async function resetDocSync(ctx: { db: any }, docId: string, content: string): Promise<void> {
  const snapshots = await ctx.db
    .query("doc_snapshots")
    .withIndex("id_version", (q: any) => q.eq("id", docId))
    .collect();
  const deltas = await ctx.db
    .query("doc_deltas")
    .withIndex("id_version", (q: any) => q.eq("id", docId))
    .collect();
  for (const d of deltas) await ctx.db.delete(d._id);

  const json = JSON.stringify(markdownToDoc(content));
  // Past every version an open editor can hold, snapshots AND deltas: the
  // newest snapshot often trails the deltas. A version at or below one a tab
  // already reached would let that tab keep syncing steps written against
  // the old content on top of the new (docSync's stepsAfter refuses only
  // clients behind the rewrite).
  const version = Math.max(0, ...snapshots.map((s: any) => s.version), ...deltas.map((d: any) => d.version)) + 1;

  if (snapshots.length > 0) {
    const latest = snapshots.reduce((a: any, b: any) => a.version > b.version ? a : b);
    // Write the compressed form and drop any legacy uncompressed content so the
    // row carries exactly one representation (see doc_snapshots in schema.ts).
    await ctx.db.patch(latest._id, {
      content_gz: packSnapshotContent(json),
      content: undefined,
      version,
    });
    for (const s of snapshots) {
      if (s._id !== latest._id) await ctx.db.delete(s._id);
    }
  } else {
    await ctx.db.insert("doc_snapshots", { id: docId, version, content_gz: packSnapshotContent(json) });
  }
}
