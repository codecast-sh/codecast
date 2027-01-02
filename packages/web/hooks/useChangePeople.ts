// Who and what each change on a list is for (docs/architecture/changes.md CH4, CH13): its owners (lib/changes/owner) as
// people this window can name, and its task as the store or its run names it. Both read what other feeds hold and ask
// for nothing of their own.
import { useMemo } from "react";
import type { RepoChange } from "./useChangesOf";
import type { ChangeTaskRef } from "../lib/changes/listGroups";
import { changeOwners, type ChangeOwners, type PeopleBook } from "../lib/changes/owner";
import { useInboxStore } from "../store/inboxStore";
import { useTeamRosterIdentity, useViewerIdentity, type RosterIdentity } from "./useTeamRoster";

type Row = Record<string, unknown> | undefined;
type Tables = Record<"sessions" | "conversations" | "tasks", Record<string, Row> | undefined>;
const tables = (s: unknown) => s as Tables;

/** Some fields of some rows as one number, read on every store write: it builds nothing. */
function digest(ids: ReadonlyArray<string>, field: (id: string) => string): number {
  let h = 0x811c9dc5;
  for (const id of ids) {
    const v = field(id);
    for (let i = 0; i < v.length; i++) h = Math.imul(h ^ v.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 0x2c, 0x01000193);
  }
  return h >>> 0;
}

const sessionOwner = (s: Tables, id: string) => String((s.sessions?.[id] ?? s.conversations?.[id])?.user_id ?? "");
const taskWords = (s: Tables, id: string) => { const t = s.tasks?.[id]; return t ? `${t.short_id ?? ""} ${t.title ?? ""}` : ""; };
const listOf = (ids: Iterable<string>) => [...new Set(ids)].sort().join(",");
const split = (key: string) => (key ? key.split(",") : []);

export type ChangePerson = { id: string | null; name: string; image?: string };
export type ChangePeople = {
  ownersOf: (c: RepoChange) => ChangeOwners;
  /** The face a row shows; null for a change nobody is known to own. */
  faceOf: (c: RepoChange) => ChangePerson | null;
  taskOf: (c: RepoChange) => ChangeTaskRef | null;
};

const personName = (m: RosterIdentity) => m.name || m.display_name || m.github_username || "";

export function useChangePeople(changes: ReadonlyArray<RepoChange>): ChangePeople {
  const roster = useTeamRosterIdentity();
  const me = useViewerIdentity();
  const people = useMemo(() => {
    const all = new Map(roster.map((m) => [m._id, m]));
    if (me && !all.has(me._id)) all.set(me._id, me);
    return all;
  }, [roster, me]);
  // The machines this window knows by id are the viewer's own.
  const machines = useInboxStore((s) => ((s as unknown as { machineRoster?: ReadonlyArray<{ device_id: string }> }).machineRoster ?? []).map((m) => m.device_id).join(","));
  const sessions = useMemo(() => split(listOf(changes.flatMap((c) => (c.record ? [] : c.writers.flatMap((w) => (w.conversation_id ? [w.conversation_id] : [])))))), [changes]);
  const tasks = useMemo(() => split(listOf(changes.flatMap((c) => [c.record?.task_id, c.ship?.task_id].filter((id): id is string => !!id)))), [changes]);
  const sessionSig = useInboxStore((s) => digest(sessions, (id) => sessionOwner(tables(s), id)));
  const taskSig = useInboxStore((s) => digest(tasks, (id) => taskWords(tables(s), id)));

  return useMemo(() => {
    const s = tables(useInboxStore.getState());
    const mine = new Set(split(machines));
    const logins = new Map([...people.values()].flatMap((m) => (m.github_username ? [[m.github_username.toLowerCase(), m._id] as const] : [])));
    const book: PeopleBook = {
      byLogin: (login) => logins.get(login.toLowerCase()) ?? null,
      bySession: (id) => sessionOwner(s, id) || null,
      byDevice: (id) => (me && mine.has(id) ? me._id : null),
    };
    const owners = new Map(changes.map((c) => [c.key, changeOwners(c, book)]));
    const ownersOf = (c: RepoChange) => owners.get(c.key) ?? changeOwners(c, book);
    return {
      ownersOf,
      faceOf: (c) => {
        const o = ownersOf(c);
        const known = o.ids.map((id) => people.get(id)).find(Boolean);
        const name = known ? personName(known) : o.name;
        return name ? { id: known?._id ?? null, name, image: known?.image ?? known?.github_avatar_url } : null;
      },
      taskOf: (c) => {
        const id = c.record?.task_id ?? c.ship?.task_id ?? null;
        const row = id ? s.tasks?.[id] : undefined;
        const short_id = (row?.short_id as string | undefined) ?? c.ship?.task_short_id ?? null;
        return id || short_id ? { id, short_id, title: (row?.title as string | undefined) ?? c.ship?.task_title ?? null } : null;
      },
    };
  }, [changes, people, me, machines, sessionSig, taskSig]); // eslint-disable-line react-hooks/exhaustive-deps -- the sigs stand for the rows read inside
}
