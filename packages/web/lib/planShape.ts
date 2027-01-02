// Everything the page draws of one block of a plan, as one text that is equal for two blocks exactly when the page draws them the
// same (docs/architecture/plan-review.md P9). It is the parse tree written out whole, so a change nobody thought of is still a
// change: which words are bold or linked, where a line breaks, what sits inside a list item or a quote, and the code there as
// written. What the page draws the same is written the same: the tree holds no markers or padding, a reference is written as its
// target, a soft wrap is a space, and nested emphasis is written without its order. Pure.
import type { Definition, FootnoteDefinition, Nodes, Root } from "mdast";

export type PlanRefs = { defs: Map<string, { url: string; title: string }>; notes: Map<string, FootnoteDefinition> };

/** The link and footnote definitions of a text, wherever they sit (a quote or a list item may hold one). The first of a name counts. */
export function refsOf(tree: Root): PlanRefs {
  const refs: PlanRefs = { defs: new Map(), notes: new Map() };
  const visit = (node: Root | Nodes) => {
    if (node.type === "definition") {
      const d = node as Definition;
      if (!refs.defs.has(d.identifier)) refs.defs.set(d.identifier, { url: d.url, title: d.title ?? "" });
      return;
    }
    if (node.type === "footnoteDefinition" && !refs.notes.has(node.identifier)) refs.notes.set(node.identifier, node);
    if ("children" in node) for (const child of node.children) visit(child as Nodes);
  };
  visit(tree);
  return refs;
}

export function shapeOf(root: Nodes | readonly Nodes[], refs: PlanRefs): string {
  const out: string[] = [];
  // The stretch of words being written: its look, and the words so far.
  let look: string | null = null;
  let run = "";
  const flush = () => {
    if (look !== null) out.push(JSON.stringify([look, run.replace(/\s+/g, " ")]));
    look = null;
    run = "";
  };
  // Bold inside italic is drawn as italic inside bold is.
  const lookOf = (marks: readonly string[]) => [...new Set(marks)].sort().join("\u0001");
  const words = (value: string, marks: readonly string[]) => {
    const next = lookOf(marks);
    // A space has no look of its own: it goes with the words before it.
    if (look !== null && look !== next && value.trim()) flush();
    if (look === null) look = next;
    run += value;
  };
  const token = (...parts: unknown[]) => { flush(); out.push(JSON.stringify(parts)); };
  const kids = (nodes: readonly Nodes[], marks: readonly string[]) => { for (const n of nodes) visit(n, marks); };
  const visit = (node: Nodes, marks: readonly string[]): void => {
    switch (node.type) {
      case "text": return words(node.value, marks);
      case "inlineCode": return words(node.value, [...marks, "code"]);
      case "emphasis": return kids(node.children, [...marks, "em"]);
      case "strong": return kids(node.children, [...marks, "strong"]);
      case "delete": return kids(node.children, [...marks, "del"]);
      case "link": return kids(node.children, [...marks, `link ${JSON.stringify([node.url, node.title ?? ""])}`]);
      case "linkReference": {
        const def = refs.defs.get(node.identifier);
        return kids(node.children, [...marks, `link ${JSON.stringify([def?.url, def?.title ?? ""])}`]);
      }
      case "image": return token("image", node.alt ?? "", node.url, node.title ?? "", lookOf(marks));
      case "imageReference": {
        const def = refs.defs.get(node.identifier);
        return token("image", node.alt ?? "", def?.url, def?.title ?? "", lookOf(marks));
      }
      // Its number is in the block's words, and its text is the footnote facet's.
      case "footnoteReference": return token("note", lookOf(marks));
      case "break": return token("break");
      case "code": return token("code", node.lang ?? "", node.meta ?? "", node.value);
      case "html": return token("html", node.value.replace(/\s+/g, " ").trim());
      case "definition":
      case "footnoteDefinition": return;
      default: {
        const own = node.type === "heading" ? [node.depth]
          : node.type === "list" ? [node.ordered ? node.start ?? 1 : "ul"]
          : node.type === "listItem" ? [node.checked ?? null]
          : node.type === "table" ? [(node.align ?? []).map((a) => a ?? null)] : [];
        token(node.type, ...own);
        if ("children" in node) kids(node.children as Nodes[], []);
        token("end");
      }
    }
  };
  kids(Array.isArray(root) ? root : [root as Nodes], []);
  flush();
  return out.join("");
}
