import { isDraft } from "mutative";

// Mutative finalizes a recipe by walking every value the recipe assigned and
// swapping each draft it finds for the finished object, but it skips a frozen
// value without looking inside. A frozen object that holds a draft therefore
// commits with the draft still in it, revoked the moment the recipe ends, and
// the next read anywhere throws "Cannot perform 'get' on a proxy that has been
// revoked". Freezing a whole collection is still worth it (the commit does not
// walk thousands of rows nobody changed), so it goes through freezeTable.

/**
 * Freeze a store value whole when it holds no draft at its top level. One that
 * does stays unfrozen, so the commit's walk finalizes the drafts in place; the
 * next push freezes it again. A draft arrives here when a value was built by
 * spreading or reading through a draft (`{ ...draft.rows }`).
 */
export function freezeTable<T extends object>(value: T): T {
  for (const key in value) {
    const v = (value as any)[key];
    if (v !== null && typeof v === "object" && isDraft(v)) return value;
  }
  return Object.freeze(value);
}

function isRevoked(value: object): boolean {
  try {
    Object.getPrototypeOf(value);
    return false;
  } catch {
    return true;
  }
}

/**
 * Where a commit left a revoked draft: each `key.id` (and `key.id.field`) of a
 * frozen top-level value that changed between `prev` and `next`. Only frozen
 * values are read, because mutative finalizes every other one itself.
 */
export function revokedDraftPaths(prev: Record<string, any>, next: Record<string, any>): string[] {
  const found: string[] = [];
  for (const key of Object.keys(next)) {
    const value = next[key];
    if (value === prev[key] || value === null || typeof value !== "object" || !Object.isFrozen(value)) continue;
    for (const id of Object.keys(value)) {
      const row = value[id];
      if (row === null || typeof row !== "object") continue;
      if (isRevoked(row)) {
        found.push(`${key}.${id}`);
        continue;
      }
      for (const field of Object.keys(row)) {
        const v = row[field];
        if (v !== null && typeof v === "object" && isRevoked(v)) found.push(`${key}.${id}.${field}`);
      }
    }
  }
  return found;
}
