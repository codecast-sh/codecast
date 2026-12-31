// Whose a change is (docs/architecture/changes.md CH4, CH13): the owner its record names; for a row with no record, the
// strongest fact it joins: its pull request's author, else the people whose sessions wrote it, else the devices its
// checkouts sit on, else its commit's author. Mine and the face on a row both read this one answer. Pure.
import type { AssembledChange } from "./assemble";

/** What a derived row holds of who made it, as the rows it came from name people. */
export type ChangeBy = {
  /** Its pull request's author on GitHub. */
  login?: string | null;
  /** People the rows name outright: a commit's session's owner, a run's. */
  people?: ReadonlyArray<string>;
  devices?: ReadonlyArray<string>;
  /** A commit's author, as git spells it. */
  author?: string | null;
};

/** How this window turns each of those into a person; null where it cannot. */
export type PeopleBook = {
  byLogin: (login: string) => string | null;
  bySession: (conversationId: string) => string | null;
  byDevice: (deviceId: string) => string | null;
};

/** `ids`: every person it belongs to, the first the one a row shows. `name`: a person this window has no id for. */
export type ChangeOwners = { ids: ReadonlyArray<string>; name: string | null };

const NOBODY: ChangeOwners = { ids: [], name: null };
const known = (ids: ReadonlyArray<string | null>): string[] => [...new Set(ids.filter((id): id is string => !!id))];

export function changeOwners(c: Pick<AssembledChange, "record" | "writers" | "by">, book: PeopleBook): ChangeOwners {
  if (c.record) return { ids: [c.record.user_id], name: null };
  const by = c.by;
  if (by?.login) {
    const id = book.byLogin(by.login);
    return { ids: id ? [id] : [], name: by.login };
  }
  const people = known([...(by?.people ?? []), ...c.writers.map((w) => (w.conversation_id ? book.bySession(w.conversation_id) : null))]);
  if (people.length) return { ids: people, name: null };
  const devices = known((by?.devices ?? []).map(book.byDevice));
  if (devices.length) return { ids: devices, name: null };
  return by?.author ? { ids: [], name: by.author } : NOBODY;
}

export const isMine = (owners: ChangeOwners, me: string | null | undefined): boolean => !!me && owners.ids.includes(me);
