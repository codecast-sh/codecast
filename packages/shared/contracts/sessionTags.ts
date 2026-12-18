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

/** The people a session's text tags, from those it may name, without the writer. */
export function taggedPeople<P extends Person>(text: string, people: readonly P[], writerId?: string): P[] {
  const { handles, names } = sessionTagRefs(text);
  if (!handles.length && !names.length) return [];
  const byHandle = new Set(handles);
  const byName = new Set(names);
  return people.filter((p) =>
    !p.is_bot && String(p._id) !== writerId
    && ((!!p.github_username && byHandle.has(p.github_username.toLowerCase())) || (!!p.name && byName.has(p.name))));
}

/** The result of a tag (the dispatch side effect tagIntoSession). */
export type SessionTagResult = {
  tagged: Array<{ id: string; name: string }>;
  /** Tagged people who cannot see this private session, so were not told. */
  need_access: Array<{ id: string; name: string }>;
  /** Whether the writer may bring them in: an owner of a session routed to a team. */
  can_bring_in: boolean;
  /** Why not, when not: only an owner may, and a personal session has no team to bring anyone into. */
  bring_in_blocked?: "not_owner" | "personal";
};
