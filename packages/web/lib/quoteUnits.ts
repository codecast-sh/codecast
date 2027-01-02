// The set of "quote units" inside a rendered assistant message body — the
// smallest pieces a reader can quote on their own. Normally each unit is a
// top-level block (paragraph, heading, code fence, table, blockquote, the
// ★ Insight card…), i.e. a direct child of the `.cc-content` column. Two
// exceptions: a bulleted/numbered LIST is expanded into one unit per <li>, and a
// TABLE into one unit per row (header row included), so a reader can quote a
// single bullet or row instead of the whole list or table. The phone splits a
// message the same way (packages/mobile/lib/messageComments), so both number a
// message's units alike.
//
// `blockIndex` (PendingComment) is just a flat index into this ordering, so BOTH
// quote entry points — the hover handle in MessageReview and the text-selection
// toolbar — must resolve indices against this single source of truth, or their
// indices would disagree and a comment would anchor to the wrong line.

/** Marks a canvas's shadow host (components/HtmlSnippet): a selection inside
 *  one is found through it (lib/quoteSelection), and it stands in for that
 *  selection when the quote unit is resolved. */
export const CANVAS_HOST_CLASS = "cc-canvas-host";

// Ordered quote units for a content column. A top-level <ul>/<ol> contributes its
// direct <li> children, a top-level <table> its rows; every other top-level
// block contributes itself. A doc
// transclusion ([data-doc-embed], see DocEmbed) contributes the blocks of its
// body under the same rules, so each line of an embedded doc is quotable on its
// own — the card's header stays un-quotable chrome.
export function getQuoteUnits(content: HTMLElement | null): HTMLElement[] {
  if (!content) return [];
  const units: HTMLElement[] = [];
  collectUnits(content, units);
  return units;
}

function collectUnits(container: HTMLElement, units: HTMLElement[]) {
  for (const child of Array.from(container.children) as HTMLElement[]) {
    // An open reveal band's slot (lib/revealHost) is chrome under a line, not
    // a line: skipping it keeps every unit after it at its index.
    // So is a folded working note among the words.
    if (child.hasAttribute("data-reveal-slot") || child.hasAttribute("data-internal-note")) continue;
    if (child.tagName === "OL" || child.tagName === "UL") {
      const items = (Array.from(child.children) as HTMLElement[]).filter((li) => li.tagName === "LI" && !li.hasAttribute("data-reveal-slot"));
      if (items.length) {
        units.push(...items);
        continue;
      }
    }
    if (child.tagName === "TABLE") {
      const rows = tableRows(child);
      if (rows.length) {
        units.push(...rows);
        continue;
      }
    }
    if (child.hasAttribute("data-doc-embed")) {
      // First match in document order is this embed's own body (a nested
      // embed's body comes later), so recursion sees each level exactly once.
      const body = child.querySelector("[data-doc-embed-body]") as HTMLElement | null;
      if (body) {
        collectUnits(body, units);
        continue;
      }
    }
    units.push(child);
  }
}

// A table's rows in document order: those of its <thead>/<tbody>/<tfoot>
// sections, and any <tr> that sits directly under the table. A row or item
// that carries data-reveal-slot is chrome drawn between lines (a removed line
// in the plan's Changes view), not a line.
function tableRows(table: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (const part of Array.from(table.children) as HTMLElement[]) {
    if (part.tagName === "TR" && !part.hasAttribute("data-reveal-slot")) rows.push(part);
    else if (part.tagName === "THEAD" || part.tagName === "TBODY" || part.tagName === "TFOOT") {
      rows.push(...(Array.from(part.children) as HTMLElement[]).filter((tr) => tr.tagName === "TR" && !tr.hasAttribute("data-reveal-slot")));
    }
  }
  return rows;
}

// A unit's words as a quote carries them. A table row reads as its cells joined
// by " | " (innerText would join them with tabs), the same text the phone gives
// a row, so a quote made on one device finds its row on the other.
export function unitText(el: HTMLElement): string {
  if (el.tagName === "TR") {
    return (Array.from(el.children) as HTMLElement[]).map((cell) => (cell.innerText ?? cell.textContent ?? "").trim()).join(" | ");
  }
  return el.innerText ?? el.textContent ?? "";
}

// The quote unit containing `target` (a hovered node or a selection anchor), and
// its index — found by walking up to the first ancestor that is itself a unit.
// Null when the target is outside the content column.
export function quoteUnitAt(
  content: HTMLElement | null,
  target: HTMLElement | null,
): { index: number; el: HTMLElement } | null {
  if (!content || !target) return null;
  const units = getQuoteUnits(content);
  let el: HTMLElement | null = target;
  while (el && el !== content) {
    const idx = units.indexOf(el);
    if (idx >= 0) return { index: idx, el };
    el = el.parentElement;
  }
  return null;
}

// Vertical offset (px) of a unit's top edge relative to the content column's top,
// in LAYOUT space — summed up the offsetParent chain rather than read from
// getBoundingClientRect. This matters under browser zoom (Cmd +/-): bounding rects
// report screen coordinates already multiplied by the zoom factor, but the inline
// `top` we set is in the element's own unscaled layout space (the browser scales it
// again to paint), so a rect value would apply the zoom twice and strand the handle.
// offsetTop lives in the same layout space as that `top`, so it stays aligned at any
// zoom. Summing the chain also keeps it correct for a nested <li> whose offsetParent
// is some positioned wrapper rather than `.cc-content` itself.
export function unitTop(content: HTMLElement, el: HTMLElement): number {
  let top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== content) {
    top += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return top;
}
