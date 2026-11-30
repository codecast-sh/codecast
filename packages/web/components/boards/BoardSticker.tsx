import { memo } from "react";
import { matchHandle } from "@codecast/shared/chat";
import { elementBox } from "@codecast/shared/artifacts/board";
import { useInboxStore } from "../../store/inboxStore";
import { teamMembersOf } from "../../lib/activeTeam";
import { memberAvatarUrl, memberDisplayName } from "../../lib/liveEntities";
import { AvatarImg } from "../../lib/avatarCache";
import { RoleFace } from "../org/RoleFace";
import { roleRowsOf } from "../../lib/roleRows";
import { activeTeamIdOf } from "../../lib/activeTeam";
import type { BoardPerson } from "./boardExport";
import type { BoardEl } from "./boardTypes";

type Who = { kind: "person"; name: string; image?: string } | { kind: "role"; name: string; id: string } | { kind: "unknown"; name: string };

/** Who a sticker's `@handle` names on this team: a teammate (by the handle chat
 *  mentions resolve), else a role of the active workspace, else just the handle. */
function whoOf(s: any, handle: string): Who {
  // The viewer too: a personal board has no team roster, and its faces are often the viewer's own.
  const roster = teamMembersOf(s);
  const member = matchHandle(s.currentUser && !roster.some((m: any) => m._id === s.currentUser._id) ? [...roster, s.currentUser] : roster, handle);
  if (member && !member.is_bot) return { kind: "person", name: memberDisplayName(member, handle).split(/\s+/)[0], image: memberAvatarUrl(member) };
  // Every role the viewer can see (viewerRoles, their one home), preferring one of the active workspace's kind.
  const scope = activeTeamIdOf(s) ? "team" : "user";
  const roles = roleRowsOf(s).roles.filter((r) => r.handle === handle);
  const role = roles.find((r) => r.scope_type === scope) ?? roles[0];
  if (role) return { kind: "role", name: (role.given_name || role.name || handle).split(/\s+/)[0], id: role._id };
  return { kind: "unknown", name: handle };
}

/** The faces an export draws for these handles: each person's photo and first name (a role's name; its face is drawn live only). */
export function stickerPeople(s: any, handles: Iterable<string>): Record<string, BoardPerson> {
  const out: Record<string, BoardPerson> = {};
  for (const h of handles) {
    const w = whoOf(s, h);
    out[h] = { name: w.name, ...(w.kind === "person" && w.image ? { image: w.image } : {}) };
  }
  return out;
}

/** A face sticker (`stamp @handle`): the person's photo or the role's face in a circle, their name under it. */
export const BoardSticker = memo(function BoardSticker({ el }: { el: BoardEl }) {
  const handle = String(el.who);
  // A signature of what the face shows, so roster churn elsewhere re-renders nothing.
  const sig = useInboxStore((s) => {
    const w = whoOf(s, handle);
    return `${w.kind}|${w.name}|${w.kind === "person" ? w.image ?? "" : w.kind === "role" ? w.id : ""}`;
  });
  const [kind, name, ref] = sig.split("|");
  const size = elementBox(el).w;
  const initial = (
    <span className="board-sticker-initial" style={{ fontSize: size * 0.42 }}>
      {name.charAt(0).toUpperCase()}
    </span>
  );
  return (
    <div className="board-sticker-face" style={{ width: size, height: size }}>
      {kind === "person" ? (
        <AvatarImg src={ref || undefined} alt={name} draggable={false} fallback={initial} />
      ) : kind === "role" ? (
        <RoleFace role={{ _id: ref, handle }} size={size - 6} title={name} />
      ) : (
        initial
      )}
      <span className="board-sticker-name">{name}</span>
    </div>
  );
});
