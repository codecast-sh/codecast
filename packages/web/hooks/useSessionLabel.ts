import { useEntityResolution } from "../lib/entityDisplay";
import type { ItemLine } from "../lib/priorityList";

/** A workflow step's title as what it works on: "Review · ct-9 tidy" reads "Review: <task title>", never its id. Other items keep their titles. */
export function useSessionLabel(item: ItemLine): string {
  const m = item.kind === "session" ? /^([A-Z][A-Za-z]+) · ((?:ct|pl)-\d+)\s*(.*)$/.exec(item.title) : null;
  const ref = useEntityResolution(m?.[2] ?? "", m ? (m[2].startsWith("pl-") ? "plan" : "task") : undefined);
  if (item.kind !== "session") return item.title || item.short_id;
  if (!m) return item.title || "Untitled session";
  const named = (ref.entity as { title?: string } | null)?.title;
  return `${m[1]}: ${named || m[3] || "work"}`;
}
