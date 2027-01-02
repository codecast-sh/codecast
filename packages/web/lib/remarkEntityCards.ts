import { callPartDeepHref } from "@codecast/shared/contracts";
import { parseCallRef, parseReplayRef, replayRefStart } from "@codecast/shared/entities";
import { parseEntityUrl, CONTEXTUAL_PR_REF_PREFIX, entityTypeFromId, type EntityType } from "./entityLinks";

const CARD_PREFIX = "card:";

/**
 * The types an agent's message and a doc draw as a card when the reference
 * stands alone on its line: a staffing proposal (org-staffing.md S24), a call
 * (`cl-42`, or `cl-42:15-25` the words said then), a replay (`rp-12`, or
 * `rp-12@1:23` the recorded page playing from that second), the rest of Ops
 * (`eg-N` an issue's status, count and last 72 hours, `mw-N` a metric watch's
 * live chart, `src-N` a source, `dp-N` a deploy), a flow drawn step by step,
 * and a code change (`chg-N`, where it stands and what it asks). A run of them on consecutive lines is a live dashboard. A lone task id
 * keeps the inline pill it always had; team chat promotes every type.
 */
export const ALONE_CARD_TYPES: readonly EntityType[] = ["proposal", "call", "replay", "issue", "metric", "source", "deploy", "flow", "change"];

export type EntityCardsOptions = {
  /** Only these types are promoted; every other reference stays a pill. A
   *  conversation transcript promotes a staffing proposal alone (an agent's
   *  `op-N` on its own line draws the proposal live, org-staffing.md S24) and
   *  keeps a lone task id the inline pill it always was; team chat, where a
   *  bare reference is someone sharing the object, promotes them all. */
  types?: readonly EntityType[];
  /** Promote only a reference standing alone on its line (or a list of
   *  them); one inside a sentence stays the inline pill. A transcript writes
   *  `cl-42@12:34` alone on its line to show the frame and mid-sentence to
   *  cite it. Team chat leaves it off: there a reference in a sentence also
   *  stays the pill, and its card unfurls under the paragraph (unfurl). */
  aloneOnly?: boolean;
};

/** Payloads that never become cards: date pills, doc transclusions, and a
 *  pull request named by number alone (`pr:#N|…`), which only the surrounding
 *  conversation can complete to an object and so stays an inline pill. With
 *  `types`, only a reference of one of those types. */
function cardEligible(payload: string, types?: readonly EntityType[]): boolean {
  if (/^date:/i.test(payload) || payload.startsWith("embed:") || payload.startsWith(CONTEXTUAL_PR_REF_PREFIX)) return false;
  if (!types) return true;
  // A message alone on its line (`jx72x09:3091`, a pasted message link) is
  // the message itself, wherever it is cited: an agent quoting a session shows it.
  if (payload.startsWith("msg:")) return true;
  const type = payload.startsWith("doc:") ? "doc" : entityTypeFromId(payload);
  return !!type && types.includes(type);
}

/** Set on a link that named a pull request or commit by URL: the reference
 *  is beyond doubt, so the card path keeps it a reference even when codecast
 *  holds no row for it (see EntityIdPill `certain`). */
export const REF_CERTAIN_ATTR = "data-ref-certain";

/** Set on a link that named a part of a call's recap by URL (`?part=topic-2`):
 *  the call page path with that part. The reference itself is the whole call,
 *  so it draws the call's own pill and card, and both open there. */
export const CALL_PART_ATTR = "data-call-part";

/** The plain text under an mdast node. */
export function mdastText(node: any): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  if (Array.isArray(node.children)) return node.children.map(mdastText).join("");
  return "";
}

function isEntityLink(node: any, types?: readonly EntityType[]): boolean {
  return (
    node?.type === "link" &&
    typeof node.url === "string" &&
    node.url.startsWith("entity://") &&
    // A mention ("@jx7abcd", lib/remarkChatMentions) addresses the object; it
    // is not the author sharing it, so it stays an inline pill.
    !node.data?.hProperties?.["data-mention"] &&
    cardEligible(mdastText(node), types)
  );
}

function normalizeEntityLinks(node: any) {
  if (!Array.isArray(node?.children)) return;
  for (const child of node.children) {
    if (child.type === "link") {
      const ref = parseEntityUrl(child.url);
      if (!ref) continue;
      const part = ref.type === "call" ? callPartDeepHref(child.url, ref.id) : null;
      if (part) child.data = { ...child.data, hProperties: { ...child.data?.hProperties, [CALL_PART_ATTR]: part } };
      const payload = ref.type === "doc" ? `doc:${ref.id}` : ref.id;
      child.url = `entity://${payload}`;
      child.children = [{ type: "text", value: payload }];
      if (ref.type === "pr" || ref.type === "commit") {
        child.data = { ...child.data, hProperties: { ...child.data?.hProperties, [REF_CERTAIN_ATTR]: "1" } };
      }
    } else {
      normalizeEntityLinks(child);
    }
  }
}

/** Whitespace and hard breaks — the glue between shared ids, not content. */
function isIgnorable(node: any): boolean {
  return (node.type === "text" && !node.value?.trim()) || node.type === "break";
}

/** The entity links of a references-only paragraph, or null if it has prose. */
function paragraphLinks(node: any, types?: readonly EntityType[]): any[] | null {
  if (node?.type !== "paragraph" || !Array.isArray(node.children)) return null;
  const links: any[] = [];
  for (const child of node.children) {
    if (isEntityLink(child, types)) links.push(child);
    else if (!isIgnorable(child)) return null;
  }
  return links.length > 0 ? links : null;
}

/** The entity links of a list whose every item is references-only, else null. */
function listLinks(node: any, types?: readonly EntityType[]): any[] | null {
  if (node?.type !== "list" || !Array.isArray(node.children) || node.children.length === 0) return null;
  const links: any[] = [];
  for (const item of node.children) {
    if (item?.type !== "listItem" || !Array.isArray(item.children)) return null;
    const blocks = item.children.filter((c: any) => !isIgnorable(c));
    if (blocks.length !== 1) return null;
    const itemLinks = paragraphLinks(blocks[0], types);
    if (!itemLinks) return null;
    links.push(...itemLinks);
  }
  return links;
}

function toCardRow(links: any[]): any {
  for (const link of links) {
    const payload = mdastText(link);
    link.children = [{ type: "text", value: `${CARD_PREFIX}${links.length}:${payload}` }];
    // The marker class is the authenticity check: EntityAwareLink renders a
    // card only when BOTH the payload and this class are present. Without it,
    // a hand-typed `[card:1:ct-…](url)` in a doc or task description — a
    // surface that never registered this plugin — would render a card into a
    // <p>, which is both a surprise and invalid HTML (cards are divs; only
    // this plugin re-tags the containing paragraph as a div).
    link.data = { ...link.data, hProperties: { ...link.data?.hProperties, className: "entity-card-ref" } };
  }
  return {
    type: "paragraph",
    children: links,
    data: {
      hName: "div",
      hProperties: { className: "entity-card-row", "data-card-count": String(links.length) },
    },
  };
}

/** A moment of a call (`cl-42@12:34`) or of a replay (`rp-12@1:23`). Its
 *  card is a picture (a frame, a player) that stands for a point the text is
 *  making, so a moment in running text stays the moment pill and is never
 *  unfurled under its paragraph either: prose that quotes moments (how an
 *  agent reports what it saw on a screen or a customer's page) would read as a
 *  stack of pictures below the words. Only a moment on its own line is a card. */
function isMoment(node: any): boolean {
  const text = mdastText(node);
  return parseCallRef(text)?.at_ms != null || replayRefStart(parseReplayRef(text)) != null;
}

/** Whether children[i] stands on a line of its own: nothing but other
 *  references and whitespace between it and the line breaks on either side. */
function onOwnLine(children: any[], i: number, types?: readonly EntityType[]): boolean {
  const side = (step: 1 | -1): boolean => {
    for (let j = i + step; j >= 0 && j < children.length; j += step) {
      const c = children[j];
      if (c.type === "break") return true;
      if (isEntityLink(c, types)) continue;
      if (c.type !== "text") return false;
      const v: string = c.value ?? "";
      const nl = step < 0 ? v.lastIndexOf("\n") : v.indexOf("\n");
      const rest = nl < 0 ? v : step < 0 ? v.slice(nl + 1) : v.slice(0, nl);
      if (rest.trim()) return false;
      if (nl >= 0) return true;
    }
    return true;
  };
  return side(-1) && side(1);
}

/** A paragraph with some lines made only of references: those lines become
 *  card rows in place and the prose lines around them stay paragraphs. A
 *  reference inside a sentence is left where it is (see unfurl). Null when no
 *  line is references-only. */
function paragraphBlocks(node: any, types?: readonly EntityType[]): any[] | null {
  if (node.type !== "paragraph" || !Array.isArray(node.children)) return null;
  const children: any[] = node.children;
  const cards = new Set(children.filter((c, i) => isEntityLink(c, types) && onOwnLine(children, i, types)));
  if (cards.size === 0) return null;
  const blocks: any[] = [];
  let prose: any[] = [];
  let links: any[] = [];
  const flushProse = () => {
    while (prose.length && isIgnorable(prose[0])) prose.shift();
    while (prose.length && isIgnorable(prose.at(-1))) prose.pop();
    if (prose.length) blocks.push({ ...node, children: prose });
    prose = [];
  };
  const flushLinks = () => {
    if (links.length) blocks.push(toCardRow(links));
    links = [];
  };
  for (const child of children) {
    if (cards.has(child)) {
      flushProse();
      links.push(child);
    } else if (links.length && isIgnorable(child)) {
      continue;
    } else {
      flushLinks();
      prose.push(child);
    }
  }
  flushLinks();
  flushProse();
  return blocks;
}

function walk(node: any, types?: readonly EntityType[], aloneOnly?: boolean) {
  if (!Array.isArray(node?.children)) return;
  node.children = node.children.flatMap((child: any) => {
    const list = listLinks(child, types);
    if (list) return [toCardRow(list)];
    const alone = aloneOnly ? paragraphLinks(child, types) : null;
    if (alone) return [toCardRow(alone)];
    const blocks = aloneOnly ? null : paragraphBlocks(child, types);
    if (blocks) return blocks;
    walk(child, types, aloneOnly);
    return [child];
  });
}

/** How many distinct objects a message may name in running text and still
 *  have their cards unfurled. Past this the message is listing things, and a
 *  card per item would bury the words; the pills already open each one. */
const MAX_UNFURLED = 3;

const isCardRow = (node: any) => node?.data?.hProperties?.className === "entity-card-row";

/** The references a block names inside its prose, in reading order. */
function proseLinks(node: any, types: readonly EntityType[] | undefined, out: any[] = []): any[] {
  if (isCardRow(node)) return out;
  if (isEntityLink(node, types)) {
    if (!isMoment(node)) out.push(node);
    return out;
  }
  if (Array.isArray(node?.children)) for (const c of node.children) proseLinks(c, types, out);
  return out;
}

/** A reference inside a sentence stays the inline pill, so the sentence
 *  reads whole, and its card is unfurled in one row under the block that
 *  names it (a paragraph, a whole list, a table). A blockquote unfurls inside
 *  itself. Each object unfurls once per message, and not at all when it
 *  already has a card of its own line. */
function unfurl(root: any, types?: readonly EntityType[]) {
  const shown = new Set<string>();
  const collectShown = (node: any) => {
    if (isCardRow(node)) for (const l of node.children) shown.add(l.url);
    else if (Array.isArray(node?.children)) node.children.forEach(collectShown);
  };
  collectShown(root);
  const pending = new Set(proseLinks(root, types).map((l) => l.url).filter((u) => !shown.has(u)));
  if (pending.size === 0 || pending.size > MAX_UNFURLED) return;
  const visit = (container: any) => {
    container.children = container.children.flatMap((child: any) => {
      if (child.type === "blockquote") {
        visit(child);
        return [child];
      }
      const fresh: any[] = [];
      for (const link of proseLinks(child, types)) {
        if (!pending.delete(link.url)) continue;
        fresh.push({ ...link, children: [...link.children], data: link.data && { ...link.data } });
      }
      return fresh.length ? [child, toCardRow(fresh)] : [child];
    });
  };
  visit(root);
}

export function remarkEntityCards(options?: EntityCardsOptions) {
  const types = options?.types;
  return (tree: any) => {
    normalizeEntityLinks(tree);
    walk(tree, types, options?.aloneOnly);
    if (!options?.aloneOnly) unfurl(tree, types);
  };
}
