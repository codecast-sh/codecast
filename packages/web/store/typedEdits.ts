// When this window last changed each draft and each conversation's notes, a
// clear included. Every window holds its own copy of both, so when a sign-in
// ends under several of them this decides whose is the newest (keptInput.ts).
type EditedAt = Record<string, Record<string, number>>;
const KEYS = new Set(["drafts", "reviewComments"]);
let editedAt: EditedAt = {};

/** Reads the patches of a store write (idbCache writePatchesToIDB). */
export function noteTypedEdits(patches: ReadonlyArray<{ path: unknown }>): void {
  let edits: Array<[string, string]> | null = null;
  for (const { path } of patches as ReadonlyArray<{ path: Array<string | number> }>) {
    // The first answer of the server's client state fills in drafts from elsewhere: nobody typed them here.
    if (path[0] === "clientStateInitialized") return;
    if (path.length > 1 && KEYS.has(String(path[0]))) (edits ??= []).push([String(path[0]), String(path[1])]);
  }
  for (const [key, id] of edits ?? []) (editedAt[key] ??= {})[id] = Date.now();
}

/** The times so far; the next account starts with none. */
export function takeTypedEdits(): EditedAt {
  const taken = editedAt;
  editedAt = {};
  return taken;
}
