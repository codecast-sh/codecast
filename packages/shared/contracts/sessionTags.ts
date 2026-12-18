// Tagging a person into a session (ct-112021, Cam's idea 2): a teammate named
// with @ in a session's composer is told, can open the session and type into
// it. The composer's picker writes a person as `@[Name @github]` (or `@[Name]`
// when they have no GitHub login); a bare `@github` typed by hand counts too.
// The server (convex sessionTags.ts) resolves these against the session's team;
// the composer reads the same refs to know whether a send tags anyone.

export type SessionTagRefs = { handles: string[]; names: string[] };

const BRACKETED = /@\[([^\]\n]+?)\]/g;
// A bare handle: GitHub's alphabet, not part of a word, an email, a path or a file name.
const BARE = /(?<![\w@./[-])@([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))(?![\w./@-])/g;

export function sessionTagRefs(text: string): SessionTagRefs {
  const handles = new Set<string>();
  const names = new Set<string>();
  for (const m of text.matchAll(BRACKETED)) {
    const inner = m[1].trim();
    const at = inner.match(/^(.*?)\s+@([A-Za-z0-9-]+)$/);
    if (at) handles.add(at[2].toLowerCase());
    else if (inner) names.add(inner);
  }
  for (const m of text.replace(BRACKETED, " ").matchAll(BARE)) handles.add(m[1].toLowerCase());
  return { handles: [...handles], names: [...names] };
}

export const hasSessionTagRefs = (text: string): boolean => {
  const refs = sessionTagRefs(text);
  return refs.handles.length + refs.names.length > 0;
};

type Person = { _id: string; name?: string | null; github_username?: string | null; is_bot?: boolean | null };

/** The picker shortens a label past this many characters and ends it with "..." (useComposerAutocomplete). */
const PICKER_LABEL_MAX = 30;

/** The people a session's text tags, from those it may name, without the writer. A name tags someone only when it
 *  names exactly one of them: two teammates of the same name are neither told. A name the picker shortened matches the
 *  one person whose name it begins. */
export function taggedPeople<P extends Person>(text: string, people: readonly P[], writerId?: string): P[] {
  const { handles, names } = sessionTagRefs(text);
  if (!handles.length && !names.length) return [];
  const pool = people.filter((p) => !p.is_bot && String(p._id) !== writerId);
  const byHandle = new Set(handles);
  const picked = new Set(pool.filter((p) => !!p.github_username && byHandle.has(p.github_username.toLowerCase())));
  for (const name of names) {
    const cut = name.endsWith("...") && name.length === PICKER_LABEL_MAX + 3 ? name.slice(0, PICKER_LABEL_MAX) : null;
    const named = pool.filter((p) => !!p.name && (p.name === name || (!!cut && p.name.length > PICKER_LABEL_MAX && p.name.startsWith(cut))));
    if (named.length === 1) picked.add(named[0]);
  }
  return pool.filter((p) => picked.has(p));
}

/** The result of a tag (the dispatch side effect tagIntoSession). */
export type SessionTagResult = {
  tagged: Array<{ id: string; name: string }>;
  /** Tagged people who cannot see this private session, so were not told. */
  need_access: Array<{ id: string; name: string }>;
  /** Whether the writer may bring them in: the session's runner, the owner who can revoke it beside their composer. */
  can_bring_in: boolean;
  /** Why not, when not. */
  bring_in_blocked?: "not_owner";
};
