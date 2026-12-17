"use client";

/**
 * The owners menu's model under the session_owners model (components/OwnersMenu):
 * the owner rows, the candidates (where it came from first: the session it
 * worked for or that started it, the role it had, that session's role; then
 * teammates, suggested roles with a reason, the rest of the roles), the staged change and its chips, the keyboard's
 * highlight, the handoff note for the people it hands the session to, and
 * Save, which sends the whole change, note included, in one store action
 * (applySessionOwners). Until the first edit the menu follows the live
 * owners; the first edit freezes what it started from, which Save diffs
 * against (lib/ownersDraft).
 *
 * The highlight is one ring: the owner rows, then the candidates; nothing is
 * highlighted on open, and typing highlights the first match. Enter adds the
 * highlighted candidate.
 *
 * MOBILE-SAFE: no DOM.
 */

import { useState } from "react";
import { useInboxStore } from "../store/inboxStore";
import { useOwnerCandidates, pickRoster } from "./useOwners";
import { useSessionRoleFacts } from "./useOwnersStoreEnv";
import { isPerson } from "@codecast/shared/team/memberKind";
import { activeTeamIdOf, teamMembersOf } from "../lib/activeTeam";
import { teamHasFeature } from "../lib/teamFeatureRule";
import { addPerson, diffOwners, releaseParent, removePerson, removeRole, setParent, setRole, type OwnersDraft } from "../lib/ownersDraft";
import { mayHandToIn, ownersChangeRefusalIn, seatRoleOf, type OwnerRestoreRow, type SessionOwnersChange } from "../store/sessionOwnersSlice";
import { memberName, roleOwnerOf, type OwnerPerson, type OwnerRoleFace, type SessionOwnersView } from "./useSessionOwners";
import type { OrgRole } from "../components/org/orgTypes";

const SUGGESTED_ROLES = 3;

/** `origin`: why it is offered first, when it is where the session came from. */
export type OwnerCandidate =
  | { key: string; kind: "person"; person: OwnerPerson; member: any; origin?: undefined }
  | { key: string; kind: "role"; role: OrgRole; origin?: string }
  | { key: string; kind: "session"; id: string; title: string; adopt: boolean; origin: string };

/** One owner row as the menu lists it. */
export type OwnerMenuRow = {
  key: string;
  kind: "person" | "role" | "session" | "team";
  person?: OwnerPerson;
  role?: OwnerRoleFace;
  name: string;
  sub: string;
  mine: boolean;
  /** Null: it cannot go (the only owner). */
  onRemove: (() => void) | null;
  removeLabel: string;
};

export function useOwnersMenu(conversationId: string, view: SessionOwnersView, opts: { open: boolean }) {
  const currentUser = useInboxStore((s) => s.currentUser);
  // The session team's roster and the org's roles, for the menu's lifetime alone.
  const serverRoster = useOwnerCandidates(conversationId, currentUser, opts.open);
  const roster = useInboxStore(teamMembersOf) as any[];
  const { liveRoles, isStandingThread, seatRoleId } = useSessionRoleFacts(conversationId);
  const sessionWork = useInboxStore((s: any) => {
    const row = s.sessions?.[s.resolveLiveSessionId(conversationId)] ?? s.conversations?.[conversationId];
    return `${row?.project_id ?? ""}|${row?.active_plan?._id ?? ""}|${row?.active_plan?.title ?? ""}|${row?.team_session ? 1 : ""}|${row?.team_id ?? ""}`;
  });
  const [projectId, planId, planTitleRaw, teamSessionMark, sessionTeamId] = sessionWork.split("|");
  // A team session: the team owns it and no person does (the row's
  // team_session stamp), so it sits in every member's inbox. Offered where the
  // session's team (else the active one) has team sessions on.
  const teamSession = !!teamSessionMark;
  const teamOf = (s: any) => sessionTeamId || activeTeamIdOf(s);
  const teamSessionsOn = useInboxStore((s: any) => teamHasFeature(s.teams, teamOf(s), "team_sessions"));
  const teamName = useInboxStore((s: any) => ((s.teams as any[]) ?? []).find((t) => String(t?._id) === String(teamOf(s)))?.name as string | undefined) ?? "the team";
  const projectTitle = useInboxStore((s: any) => (projectId ? ((s.projects?.[projectId]?.title as string | undefined) ?? null) : null));
  // Where it came from (the owners read): the parent a person released it
  // from, the session that spawned it, the role a change took off it.
  const releasedParent = view.read?.released_parent ?? null;
  const spawnedBy = view.read?.spawned_by ?? null;
  const originSessionId = view.parent?.id ?? releasedParent?.conversation_id ?? spawnedBy?.conversation_id ?? null;
  const originSeatRole = useInboxStore((s: any) => seatRoleOf(s, originSessionId));
  const mayRestore = useInboxStore((s: any) => !view.parent || mayHandToIn(s, view.parent.id));

  const live = view.draft;
  const [edit, setEdit] = useState<{ initial: OwnersDraft; draft: OwnersDraft } | null>(null);
  const initial = edit?.initial ?? live;
  const draft = edit?.draft ?? live;
  const setDraft = (f: (d: OwnersDraft) => OwnersDraft) => setEdit((e) => ({ initial: e?.initial ?? live, draft: f(e?.draft ?? live) }));
  const [query, setQueryRaw] = useState("");
  const [hi, setHi] = useState(-1);
  const [moreRoles, setMoreRoles] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Making it a team session replaces every owner, so it is staged alone: the
  // team row stands in for the owners until Save or ×.
  const [teamStaged, setTeamStaged] = useState(false);
  // A team session handed to people: they replace the team on Save.
  const [handTo, setHandTo] = useState<string[]>([]);
  // What the people it is handed to should know: it rides the change into
  // their one assignment notification.
  const [note, setNote] = useState("");
  const meId = view.meId;
  const readOnly = !view.canEdit;

  const people = pickRoster(serverRoster, roster).filter(isPerson);
  const personById = new Map<string, OwnerPerson>();
  for (const p of people) personById.set(String(p._id), { _id: String(p._id), name: memberName(p), image: p.image || p.github_avatar_url || undefined });
  const personOf = (id: string): OwnerPerson => (id === meId ? view.personOf(id) : personById.get(id) ?? view.personOf(id));

  const q = query.trim().toLowerCase();
  const matches = (...texts: (string | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q));
  const offerRoles = isStandingThread ? [] : liveRoles.filter((r) => r._id !== draft.role?.role_id && matches(r.name, r.handle));
  const fromSession = view.parent || releasedParent ? "Role of the session it worked for" : "Role of the session that started it";
  // The roles it came from lead, each with why; the rest follow as before.
  const originRoleReasons = new Map<string, string>();
  if (view.read?.released_role) originRoleReasons.set(view.read.released_role.role_id, "Owned it before");
  const releasedTitle = releasedParent ? releasedParent.title ?? `Session ${releasedParent.short_id}` : null;
  const spawnerTitle = spawnedBy ? spawnedBy.title ?? `Session ${spawnedBy.short_id}` : null;
  const originSession: Extract<OwnerCandidate, { kind: "session" }> | null =
    releasedParent && !initial.parent && draft.parent !== releasedParent.conversation_id && matches(releasedTitle!)
      ? { key: `s:${releasedParent.conversation_id}`, kind: "session", id: releasedParent.conversation_id, title: releasedTitle!, adopt: false, origin: "Worked for it before" }
      : spawnedBy?.adoptable && !initial.parent && !releasedParent && draft.parent !== spawnedBy.conversation_id && matches(spawnerTitle!)
        ? { key: `s:${spawnedBy.conversation_id}`, kind: "session", id: spawnedBy.conversation_id, title: spawnerTitle!, adopt: true, origin: "Started it" }
        : null;
  // That session's role, unless that session (the role's own standing
  // session, so the same agent) is offered above or already owns it.
  const seatOffered = originSession?.id === originSessionId || draft.parent === originSessionId;
  if (originSeatRole && !originRoleReasons.has(originSeatRole) && !seatOffered) originRoleReasons.set(originSeatRole, fromSession);
  const originRoles = [...originRoleReasons.keys()].map((id) => offerRoles.find((r) => r._id === id)).filter((r): r is OrgRole => !!r);
  const otherRoles = offerRoles.filter((r) => !originRoles.includes(r));
  const sessionTitleOf = (id: string) =>
    view.parent?.id === id ? view.parent.title
      : releasedParent?.conversation_id === id ? releasedTitle!
        : spawnedBy?.conversation_id === id ? spawnerTitle!
          : "Session it works for";
  const planTitle = planTitleRaw || null;
  // Why a role is suggested: its area holds this session's project or plan.
  const reasonOf = (r: OrgRole): string | null =>
    projectId && r.scope?.project_ids?.includes(projectId) ? `This session is in ${projectTitle ?? "its project"}`
      : planId && r.scope?.plan_ids?.includes(planId) ? `This session works on ${planTitle ?? "its plan"}`
        : null;
  const fits = otherRoles.filter((r) => reasonOf(r));
  const suggested = (fits.length ? fits : otherRoles).slice(0, Math.max(0, SUGGESTED_ROLES - originRoles.length));
  const restRoles = otherRoles.filter((r) => !suggested.includes(r));
  const shownRoles = q || moreRoles ? [...suggested, ...restRoles] : suggested;
  // While you are staged to leave you are not a candidate: listing you would
  // quietly undo the leave. Remove the × instead.
  const leaving = !!meId && initial.people.includes(meId) && !draft.people.includes(meId);
  const unselected = people.filter((m) => !draft.people.includes(String(m._id)) && !(leaving && String(m._id) === meId));
  const teammates = unselected.filter((m) => matches(memberName(m), m.email));
  // Where it came from first: handing it back is why a person comes here
  // after taking it over. Then teammates: sharing with a person is the usual
  // move, a role the rarer one.
  const candidates: OwnerCandidate[] = readOnly || teamStaged ? [] : teamSession
    ? people.filter((m) => !handTo.includes(String(m._id)) && matches(memberName(m), m.email)).map((m) => ({ key: `p:${m._id}`, kind: "person" as const, person: personOf(String(m._id)), member: m }))
    : [
    ...(originSession ? [originSession] : []),
    ...originRoles.map((r) => ({ key: `r:${r._id}`, kind: "role" as const, role: r, origin: originRoleReasons.get(r._id)! })),
    ...teammates.map((m) => ({ key: `p:${m._id}`, kind: "person" as const, person: personOf(String(m._id)), member: m })),
    ...shownRoles.map((r) => ({ key: `r:${r._id}`, kind: "role" as const, role: r })),
  ];

  const add = (c: OwnerCandidate) => {
    setNotice(null);
    if (teamSession) {
      if (c.kind === "person") setHandTo((h) => [...h, c.person._id]);
      return;
    }
    // Putting back the role whose seat started it puts its seat back too
    // (removing that role let both go).
    const seatBack = c.kind === "role" && !!initial.parent && view.parent?.seatRoleId === c.role._id;
    setDraft((d) => (c.kind === "session" ? setParent(d, c.id, { adopt: c.adopt })
      // A role and a newly adopted session cannot both own it (an adopt takes
      // the role off): the role wins, and the staged adopt goes.
      : c.kind === "role" ? { ...setRole(d, roleOwnerOf(c.role)), ...(seatBack || (d.parent && d.parent !== initial.parent && d.parent !== releasedParent?.conversation_id) ? { parent: initial.parent } : {}) }
        : addPerson(d, c.person._id)));
  };
  /** Offered: the team may own it, and does not yet. */
  const offerTeam = !readOnly && !teamSession && !teamStaged && teamSessionsOn && !q;
  const stageTeam = () => { setNotice(null); setTeamStaged(true); };
  /** The team takes it (everyone), or you take it back from the team. */
  const setTeamOwned = (owned: boolean) => {
    if (!owned && !meId) return Promise.resolve();
    return setOwners(owned ? ["everyone"] : [meId!]);
  };
  /** Replaces every owner, the team included, with these. */
  const setOwners = (owners: string[], handoff?: string) => useInboxStore.getState().reparentOrgSession(conversationId, { kind: "user", owners, mode: "set" }, handoff ? { note: handoff } : undefined);

  // Only the people who hold an owner row (people_ids); people_info is detail.
  const snapshots: OwnerRestoreRow[] = (view.read?.people_ids ?? []).map((id) => view.read!.people_info[id])
    .filter((p): p is NonNullable<typeof p> => !!p?.added_by && p.added_at != null)
    .map((p) => ({ user_id: String(p.user_id), added_by: String(p.added_by), added_at: p.added_at!, ...(p.seen_at != null ? { seen_at: p.seen_at } : {}), ...(p.note ? { note: p.note } : {}) }));
  const diff = diffOwners(initial, draft, { meId: meId ?? undefined, snapshots, meRuns: !!meId && view.runnerId === meId, releasedParent: releasedParent?.conversation_id ?? null, mayRestore });

  // A parent that is the role's own standing session is the same agent: the
  // role's row stands for both, and removing it releases both.
  const draftSeatRole = draft.parent === view.parent?.id ? view.parent?.seatRoleId : draft.parent === originSessionId ? originSeatRole : null;
  const parentIsRole = !!draft.parent && !!draft.role && draftSeatRole === draft.role.role_id;
  // The only owner left cannot go: the session must keep one.
  const ownerCount = draft.people.length + (draft.role ? 1 : 0) + (draft.parent && !parentIsRole ? 1 : 0);
  const solo = ownerCount <= 1;
  const rows: OwnerMenuRow[] = teamStaged || teamSession ? [] : draft.people.map((id) => {
    const mine = id === meId;
    const p = personOf(id);
    const fresh = diff.added.includes(id);
    return {
      key: `p:${id}`, kind: "person", person: p, name: mine ? "You" : p.name,
      sub: fresh ? "Owner · new" : "Owner", mine,
      onRemove: solo ? null : () => setDraft((d) => removePerson(d, id)),
      removeLabel: solo ? "The only owner" : mine ? "Leave" : `Remove ${p.name}`,
    };
  });
  if (teamSession || teamStaged) {
    rows.unshift({
      key: "team", kind: "team", name: `Everyone on ${teamName}`,
      sub: teamStaged ? "Team session · new" : handTo.length ? "Team session · ends on save" : "Team session", mine: false,
      onRemove: teamStaged ? () => setTeamStaged(false) : null,
      removeLabel: teamStaged ? "Keep the owners it has" : "Take ownership to change it",
    });
    for (const id of handTo) {
      const p = personOf(id);
      rows.push({
        key: `p:${id}`, kind: "person", person: p, name: id === meId ? "You" : p.name, sub: "Owner · new", mine: id === meId,
        onRemove: () => setHandTo((h) => h.filter((x) => x !== id)), removeLabel: `Remove ${p.name}`,
      });
    }
  }
  if (draft.role && !teamStaged && !teamSession) {
    const r = draft.role as OwnerRoleFace;
    rows.push({
      key: `r:${r.role_id}`, kind: "role", role: r, name: r.name,
      sub: diff.roleAdded ? "Role · answers for you · new" : "Role · answers for you", mine: false,
      onRemove: solo ? null : () => setDraft((d) => (parentIsRole ? releaseParent(removeRole(d)) : removeRole(d))),
      removeLabel: solo ? "The only owner" : `Remove ${r.name}`,
    });
  }
  if (draft.parent && !parentIsRole && !teamStaged && !teamSession) {
    rows.push({
      key: `s:${draft.parent}`, kind: "session", name: sessionTitleOf(draft.parent),
      sub: diff.parentRestored || diff.parentAdopted ? "Session it works for · new" : "Session it works for", mine: false,
      onRemove: solo ? null : () => setDraft(releaseParent), removeLabel: solo ? "The only owner" : "Remove the session it works for",
    });
  }

  /** Offered while Save would hand it to someone other than you. */
  const offerNote = !readOnly && !teamStaged && (teamSession ? handTo : diff.added).some((id) => id !== meId);
  const handoff = offerNote ? note.trim() : "";

  const short = (id: string) => (id === meId ? "You" : personOf(id).name.split(/\s+/)[0]);
  const chips: Array<{ key: string; label: string; face: { person?: OwnerPerson; role?: OwnerRoleFace; session?: boolean; team?: boolean }; gone?: boolean }> = teamStaged ? [{ key: "+team", label: `+ Everyone on ${teamName}`, face: { team: true } }]
    : teamSession ? (handTo.length ? [
      ...handTo.map((id) => ({ key: `+${id}`, label: `+ ${short(id)}`, face: { person: personOf(id) } })),
      { key: "-team", label: `Everyone on ${teamName}`, face: { team: true }, gone: true },
    ] : []) : [
    ...diff.added.map((id) => ({ key: `+${id}`, label: `+ ${short(id)}`, face: { person: personOf(id) } })),
    ...(diff.roleAdded ? [{ key: "+role", label: `+ ${diff.roleAdded.name}`, face: { role: diff.roleAdded as OwnerRoleFace } }] : []),
    ...(draft.parent && (diff.parentRestored || diff.parentAdopted) ? [{ key: "+parent", label: `+ ${sessionTitleOf(draft.parent)}`, face: { session: true } }] : []),
    ...diff.removed.map((id) => ({ key: `-${id}`, label: id === meId ? "You leave" : short(id), face: { person: personOf(id) }, gone: true })),
    ...(diff.roleRemoved ? [{ key: "-role", label: diff.roleRemoved.name, face: { role: diff.roleRemoved as OwnerRoleFace }, gone: true }] : []),
    ...(diff.parentReleased && !(diff.roleRemoved && view.parent?.seatRoleId === diff.roleRemoved.role_id) ? [{ key: "-parent", label: view.parent?.title ?? "Its session", face: { session: true }, gone: true }] : []),
  ];

  /** Save: true when it sent something (the menu then closes). A change the
   *  shared rule refuses stays staged, with the reason. A staged team session
   *  goes through `sendTeam`, and a team session handed to people through
   *  `sendPeople`, since each replaces the owners wholesale. */
  const save = (send: (change: SessionOwnersChange, inverse: SessionOwnersChange | null) => void, sendTeam: () => void, sendPeople: (ids: string[], note?: string) => void) => {
    if (teamStaged) { sendTeam(); return true; }
    if (teamSession) {
      if (!handTo.length) return false;
      sendPeople(handTo, handoff || undefined);
      return true;
    }
    if (!diff.dirty) return false;
    const refusal = ownersChangeRefusalIn(useInboxStore.getState() as never, conversationId, diff.change);
    if (refusal) { setNotice(refusal); return false; }
    send(handoff ? { ...diff.change, note: handoff } : diff.change, diff.inverse);
    return true;
  };

  const ring = rows.length + candidates.length;
  const highlighted = hi < ring ? hi : candidates.length ? ring - 1 : -1;
  const move = (step: 1 | -1) => {
    if (ring) setHi((h) => (step > 0 ? (Math.min(h, ring - 1) + 1) % ring : (Math.max(h, 0) - 1 + ring) % ring));
  };
  /** Enter on the highlight: adds a candidate. True when it did. */
  const activate = () => {
    if (highlighted < rows.length) return false;
    const c = candidates[highlighted - rows.length];
    if (!c) return false;
    add(c);
    return true;
  };
  const setQuery = (text: string) => {
    setQueryRaw(text);
    setHi(text.trim() ? rows.length : -1);
  };

  return {
    meId, readOnly, rows, candidates, shownRoles, restRoles, teammates, moreRoles, setMoreRoles,
    query, setQuery, q, reasonOf, add, highlighted, setHighlighted: setHi, move, activate,
    diff, dirty: diff.dirty || teamStaged || handTo.length > 0, chips, notice, note, setNote, offerNote, save, isStandingThread, isSeat: !!seatRoleId,
    teamSession, teamStaged, teamName, offerTeam, stageTeam, setTeamOwned, setOwners,
  };
}

export type OwnersMenuModel = ReturnType<typeof useOwnersMenu>;
