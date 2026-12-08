import { bareEntityIdRegex, entityTypeFromId, isConvexId, parseEntityUrl, type EntityType } from "./index";

/**
 * Every object a piece of prose names, each once, in the order it first names
 * it: bare ids (inside `@[Title id]` mentions too) and codecast or GitHub URLs.
 * `type` is null for a bare 32-char Convex id, which carries no type of its
 * own; the caller resolves it (a store lookup, `entities.resolveIdType`).
 */
export function entityRefsInText(text: string | undefined | null): { type: EntityType | null; id: string }[] {
  if (!text) return [];
  const out: { type: EntityType | null; id: string }[] = [];
  const seen = new Set<string>();
  const add = (type: EntityType | null, id: string) => {
    const key = `${type ?? ""}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ type, id });
  };
  for (const m of text.matchAll(/https?:\/\/[^\s<>()\[\]]+/g)) {
    const ref = parseEntityUrl(m[0].replace(/[.,;:!?'"]+$/, ""));
    if (ref) add(ref.type, ref.id);
  }
  // URLs are masked so their path segments are not read again as bare ids.
  const prose = text.replace(/https?:\/\/[^\s<>()\[\]]+/g, " ");
  for (const m of prose.matchAll(bareEntityIdRegex())) {
    const raw = m[0];
    const type = entityTypeFromId(raw);
    if (type === "doc") add("doc", raw.replace(/^doc:/i, ""));
    else if (type) add(type, type === "session" ? raw.toLowerCase().slice(0, 7) : raw.toLowerCase());
    else if (isConvexId(raw.toLowerCase())) add(null, raw.toLowerCase());
  }
  return out;
}
