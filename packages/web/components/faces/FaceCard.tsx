import { FACE_CARD_WIDTH } from "../../lib/faces/layout";
import { teamMembersOf } from "../../lib/activeTeam";
import { selfMemberOf, selfMemberSig } from "../../lib/faces/selfMember";
// THE ONE CARD UNDER A FACE (pl-756 F8).
//
// A face on the row is the picture; this card is everything else about the
// person, in one place: who they are, what they are doing, where they are,
// and the three things you can do to them. It is the only thing that opens
// under a face. Hovering opens it after a dwell, clicking pins the same card,
// so two popups never stack, and it never repeats the photo the pointer is
// already on.
//
// Reads by member id and subscribes only while mounted: the row itself never
// subscribes to session churn for the sake of a card nobody is looking at.
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ArrowRight, ChevronRight, UserRound, X } from "lucide-react";
import { useInboxStore } from "../../store/inboxStore";
import { useCoarseNow } from "../../hooks/useCoarseNow";
import { useOpenSession } from "../../hooks/useOpenSession";
import { useOpenChatPath } from "../../hooks/useOpenDm";
import { useMissingSessionRow } from "../../hooks/useMissingSessionRow";
import { cleanTitle } from "../../lib/conversationProcessor";
import { PRESENCE_META, localTimeLine, memberDisplayName, presenceLine, teammateWhereabouts } from "../presence/memberPresence";
import { useMemberActivity } from "../presence/useMemberActivity";
import { useMemberHuddle } from "../presence/useMemberHuddle";
import { FaceActions } from "../presence/FaceActions";
import type { FaceKey } from "../presence/useFaceKey";
import { ErrorBoundary } from "../ErrorBoundary";
import { GuestTag } from "../calls/GuestTag";
import { GuestRemoveButton } from "../calls/GuestDoor";
import { FaceMessages } from "./FaceMessages";
import { useFaceChatFocus } from "../../lib/chat/faceChat";

/** The card's edge gutter: it never touches the viewport. */
const EDGE = 8;

export function FaceCard({
  memberId,
  viewerId,
  callsEnabled,
  faceKey,
  entry,
  anchor,
  density,
  onOpenProfile,
  onClose,
}: {
  memberId: string;
  viewerId: string;
  callsEnabled: boolean;
  /** The face's own key (Talk), so the card's button and the face agree. */
  faceKey: FaceKey | null;
  /** The face's row entry: who the card is about until the roster has them,
   *  so a click never opens onto nothing (ct-91259). */
  entry?: { id: string; name: string; image?: string; bot?: boolean } | null;
  /** The face's centre, in the row's coordinates: where the notch points. */
  anchor: number;
  /** In the bar the card hangs from the header, centred on the face and
   *  pushed in from the viewport's edges; in the float it sits in the band
   *  under the row, which the window is sized from. */
  density: "bar" | "float";
  onOpenProfile?: (member: any) => void;
  onClose: () => void;
}) {
  const rosterMember = useInboxStore((s) => teamMembersOf(s).find((m: any) => String(m?._id) === memberId) ?? null);
  // Your own card in a workspace whose roster lacks you (Personal): your own
  // user doc, read through a signature since it changes on every heartbeat.
  const selfSig = useInboxStore((s) => (memberId === viewerId ? selfMemberSig(s.currentUser) : ""));
  const selfMember = useMemo(() => (selfSig ? selfMemberOf(useInboxStore.getState().currentUser) : null), [selfSig]);
  // Before the roster loads (or when it lacks them) the row already knows
  // their name and face: draw the card from that, never an empty space.
  const fallback = useMemo(
    () => (entry && entry.id === memberId ? { _id: memberId, name: entry.name, image: entry.image, is_bot: entry.bot } : null),
    [entry, memberId],
  );
  const member = rosterMember ?? selfMember ?? fallback;
  if (!member) return null;
  return (
    <ErrorBoundary name="member card" level="inline">
      <FaceCardBody
        member={member}
        viewerId={viewerId}
        callsEnabled={callsEnabled}
        faceKey={faceKey}
        anchor={anchor}
        density={density}
        onOpenProfile={onOpenProfile}
        onClose={onClose}
      />
    </ErrorBoundary>
  );
}

function FaceCardBody({
  member,
  viewerId,
  callsEnabled,
  faceKey,
  anchor,
  density,
  onOpenProfile,
  onClose,
}: {
  member: any;
  viewerId: string;
  callsEnabled: boolean;
  faceKey: FaceKey | null;
  anchor: number;
  density: "bar" | "float";
  onOpenProfile?: (member: any) => void;
  onClose: () => void;
}) {
  const memberId = String(member._id);
  const isSelf = memberId === viewerId;
  const displayName = memberDisplayName(member);
  const now = useCoarseNow(15_000);
  // One source for the badge, the activity line and the fleet counts: the
  // people window reads the same hook, so no two surfaces phrase one
  // situation two ways.
  const { visual, line, fleet, room: liveRoom } = useMemberActivity(member);
  const meta = PRESENCE_META[visual];
  const time = localTimeLine(member.timezone, now);
  const presence = presenceLine(member, now);
  const presenceEchoesLine = presence.toLowerCase() === line.toLowerCase();
  const quote =
    fleet?.topStatus && fleet.topStatus.trim().split(/\s+/).length >= 3 ? fleet.topStatus.trim() : null;
  const cap = (n: number) => (n > 20 ? "20+" : String(n));

  const huddle = useMemberHuddle(member, viewerId, liveRoom, displayName);
  const readFocus = useFaceChatFocus(memberId);
  // Where they are: the session they have open, by the palette's own rule
  // (teammateWhereabouts). Only the title is subscribed, never the row.
  const where = useMemo(() => teammateWhereabouts([member], viewerId, "")[0]?.conversationId ?? null, [member, viewerId]);
  const openSession = useOpenSession();
  const storedWhereTitle = useInboxStore((s) => (where ? s.sessions[where]?.title : undefined));
  const whereInStore = useInboxStore((s) => !!(where && s.sessions[where]));
  const fetchedWhere = useMissingSessionRow(where && !whereInStore ? where : null);
  const whereTitle = storedWhereTitle ?? fetchedWhere?.title;
  const followingThem = useInboxStore((s) => s.followLeaderId === memberId);
  // A human teammate's identity block opens the DM with them, the thing a
  // reader came to the card to do (ct-102852); the profile moves to its own
  // button. Your own card and an agent's keep the block as the profile door.
  const openChat = useOpenChatPath();
  const chatDoor = !isSelf && !member.is_bot;
  const openDm = () => {
    const channelId = useInboxStore.getState().openDmChannel([memberId]);
    if (!channelId) return;
    onClose();
    openChat(`/chat/${channelId}`);
  };

  // Centred on the face, then pushed in from a viewport edge if it would
  // clip; the notch stays on the face either way.
  const { ref, shift } = useCardShift(anchor, density);

  const setStatus = (status: "available" | "busy" | "away") => {
    useInboxStore.getState().setMyStatus(status);
  };

  return (
    <div
      ref={ref}
      className="face-card"
      data-member-card
      role="dialog"
      aria-label={displayName}
      data-density={density}
      style={{ ["--anchor" as string]: `${anchor}px`, ["--shift" as string]: `${shift}px` }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      {/* The way out, always in the same corner. In the float the card stays
          while the pointer is in the window, so without it the only close on
          screen closed the whole float. */}
      <button type="button" className="face-card-close" aria-label="Close" title="Close" onClick={onClose}>
        <X className="h-3.5 w-3.5" />
      </button>
      {chatDoor && onOpenProfile && (
        <button
          type="button"
          className="face-card-close face-card-profile"
          aria-label={`Open ${displayName}'s profile`}
          title="Profile"
          onClick={() => onOpenProfile(member)}
        >
          <UserRound className="h-3.5 w-3.5" />
        </button>
      )}
      {/* The identity block is one large target: the chat with a teammate,
          the profile on your own card or an agent's. */}
      <Who
        door={chatDoor || !!onOpenProfile}
        title={chatDoor ? `Message ${displayName}` : undefined}
        onClick={() => (chatDoor ? openDm() : onOpenProfile?.(member))}
      >
        {/* No presence dot before the name: the face the pointer is on
            wears the badge, and the activity line under the name carries the
            presence in its colour. A dot here indented the name by one glyph
            while every line under it sat on the card's edge. */}
        <span className="face-card-name" data-two-corner={chatDoor && onOpenProfile ? "" : undefined}>
          <span className="truncate">{displayName}</span>
          {isSelf && <span className="face-card-you">you</span>}
          {(chatDoor || onOpenProfile) && <ChevronRight className="face-card-chev" />}
        </span>
        {/* What they are DOING leads; the presence fact and their clock
            follow, smaller. With nothing to report the activity line is the
            presence line, so the second row drops to the clock alone. */}
        <span className={`face-card-line ${meta.text}`}>{line}</span>
        {(!presenceEchoesLine || time) && (
          <span className="face-card-sub">
            {!presenceEchoesLine && <span className="face-card-presence">{presence}</span>}
            {time && <span>{presenceEchoesLine ? time : `· ${time}`}</span>}
          </span>
        )}
      </Who>

      {/* The conversation with them and a reply box, above the ways to
          reach them. Your own card and an agent's have neither. */}
      {!isSelf && !member.is_bot && (
        <FaceMessages memberId={memberId} name={displayName} focus={readFocus} onLeave={onClose} />
      )}

      {/* Where they are, and the one gesture that goes there with them. */}
      {!isSelf && (where || followingThem) && (
        <button
          type="button"
          data-sv-follow-button={followingThem ? "unfollow" : "follow"}
          className="face-card-where"
          data-on={followingThem ? "1" : undefined}
          onClick={() => {
            const st = useInboxStore.getState();
            if (followingThem) {
              st.setFollowLeader(null);
              return;
            }
            st.setFollowLeader(memberId);
            if (where) openSession(where);
          }}
        >
          <ArrowRight className="face-card-where-arrow" />
          <span className="min-w-0 flex-1">
            <span className="face-card-where-verb">{followingThem ? "Stop following" : "Follow"}</span>
            <span className="face-card-where-title">
              {where ? (whereTitle ? cleanTitle(whereTitle) : fetchedWhere === null ? "a session that no longer opens" : "a session") : "around, not in a session"}
            </span>
          </span>
        </button>
      )}

      {fleet && (fleet.working > 0 || fleet.needsYou > 0) && (
        <div className="face-card-fleet">
          <span className="face-card-fleet-row">
            {fleet.working > 0 && (
              <span className="face-card-fleet-item text-sol-text-muted">
                <span className="face-card-fleet-dot bg-sol-cyan" />
                {cap(fleet.working)} working
              </span>
            )}
            {fleet.needsYou > 0 && (
              <span className="face-card-fleet-item text-sol-yellow">
                <span className="face-card-fleet-dot bg-sol-yellow" />
                {cap(fleet.needsYou)} need{fleet.needsYou === 1 ? "s" : ""} input
              </span>
            )}
          </span>
          {quote && <span className="face-card-quote">“{quote}”</span>}
        </div>
      )}

      {member.is_bot ? (
        // An agent: nothing here calls or messages it (the server refuses a
        // DM to a bot). Its profile is the door above.
        <div className="face-card-agent">Agent: talk to it in its session or a channel</div>
      ) : isSelf ? (
        // Your own card is the status switch, and beside it the same Huddle
        // a teammate's card carries: yours starts a room of one.
        <div className="face-card-self">
          <div className="face-card-actions" data-switch="1">
            {(["available", "busy", "away"] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatus(st)}
                className="face-card-status"
                data-on={(member.status ?? "available") === st ? st : undefined}
              >
                <span className="face-card-status-dot" data-status={st} aria-hidden="true" />
                {st}
              </button>
            ))}
          </div>
          {callsEnabled && !huddle.hidden && (
            <FaceActions ptt={IDLE_PTT} blocked={null} roomKey="" ringIds={[]} huddle={huddle} show={["ring"]} size="sm" />
          )}
        </div>
      ) : !callsEnabled ? null : (
        <div className="face-card-actions">
          <FaceActions
            ptt={faceKey?.ptt ?? IDLE_PTT}
            blocked={faceKey?.blocked ?? null}
            roomKey={faceKey?.roomKey ?? ""}
            ringIds={[memberId]}
            huddle={huddle}
            show={["talk", "ring"]}
            size="sm"
            className="face-actions-fill"
          />
        </div>
      )}
    </div>
  );
}

/** The identity block: a button when there is a profile to open, else words. */
function Who({ door, title, onClick, children }: { door: boolean; title?: string; onClick: () => void; children: ReactNode }) {
  return door ? (
    <button type="button" className="face-card-who" data-door title={title} onClick={onClick}>
      {children}
    </button>
  ) : (
    <div className="face-card-who">{children}</div>
  );
}

/** A key with no room: the Talk button is drawn disabled, never absent. */
const IDLE_PTT = {
  holding: false,
  locked: false,
  live: false,
  dropped: false,
  capturing: false,
  reason: null,
  press: () => {},
  release: () => {},
};

/** The card's place: centred on its face, pushed in from a viewport edge
 *  when it would clip (the bar only; the float's band is the window). Every
 *  card under a face measures the same way. */
function useCardShift(anchor: number, density: "bar" | "float") {
  const ref = useRef<HTMLDivElement | null>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (density !== "bar" || !el || typeof window === "undefined") return;
    const r = el.getBoundingClientRect();
    if (r.width === 0) return;
    let next = 0;
    if (r.left < EDGE) next = EDGE - r.left;
    else if (r.right > window.innerWidth - EDGE) next = window.innerWidth - EDGE - r.right;
    if (next !== shift) setShift(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- measured once per anchor
  }, [anchor, density]);
  return { ref, shift };
}

/**
 * The card under a guest's face. A guest is not on the team: no presence, no
 * sessions to follow, no conversation to open, no walkie key. What there is
 * to know is who they are (the name they typed), that they came in on a link,
 * how long they have been here, and the one thing the room can do about them.
 */
export function GuestFaceCard({
  roomKey,
  identity,
  name,
  joinedAgo,
  anchor,
  density,
  onClose,
}: {
  /** The room the guest is in (the face row's room). */
  roomKey: string;
  identity: string;
  name: string;
  joinedAgo: number | null;
  anchor: number;
  density: "bar" | "float";
  onClose: () => void;
}) {
  const { ref, shift } = useCardShift(anchor, density);
  const mins = joinedAgo === null ? null : Math.floor(joinedAgo / 60_000);
  return (
    <div
      ref={ref}
      className="face-card"
      role="dialog"
      aria-label={`${name}, a guest`}
      data-density={density}
      style={{ ["--anchor" as string]: `${anchor}px`, ["--shift" as string]: `${shift}px` }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <button type="button" className="face-card-close" aria-label="Close" title="Close" onClick={onClose}>
        <X className="h-3.5 w-3.5" />
      </button>
      <div className="face-card-name pr-6">
        <span className="truncate">{name}</span>
        <GuestTag />
      </div>
      <span className="face-card-line text-sol-text-muted">
        From outside the team, in this call on a guest link
        {mins === null ? "" : mins < 1 ? " · just joined" : ` · ${mins} min`}
      </span>
      <div className="face-card-agent flex items-center gap-2">
        <span className="min-w-0 flex-1">They see and hear the call. They cannot see the team, its sessions or the thread.</span>
        <span className="shrink-0">
          <GuestRemoveButton roomKey={roomKey} identity={identity} name={name} variant="row" always />
        </span>
      </div>
    </div>
  );
}
