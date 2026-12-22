import { useCallsAvailable } from "../../lib/teamFeatures";
import { useCallback } from "react";
import type { FaceRow } from "../../lib/faces/faceRow";
import { useFaceRowSelect } from "../../hooks/useFaceRow";
import { roomHeldAsBurst } from "../../lib/faces/faceRow";
import { Headphones, Link2 } from "lucide-react";
import { useInboxStore, useTrackedStore } from "../../store/inboxStore";
import { joinCall } from "../../lib/calls/actions";
import { requestHuddleStart } from "../../lib/calls/huddleStart";
import { roomPresence, roomRoster } from "../../lib/calls/roomPresence";
import { useT } from "../../hooks/useI18n";
import { guestDisplayName, parseRoomKey, sessionRoomKey, type ChannelBuzz } from "@codecast/shared/contracts";
import { useGuestsWaiting } from "../../hooks/useLiveRooms";
import { AvatarImg } from "../../lib/avatarCache";

// The faces in a room, in one idiom: every live-room surface (this chip, the
// sidebar's Live now cluster, /calls' Happening now) shows the same overlapped
// avatars with the same initial fallback, so a room looks like itself wherever
// it appears.
export function Facepile({
  members,
  max = 3,
  size = 16,
  className = "",
}: {
  members: { user_id: string; user_name?: string; user_image?: string }[];
  max?: number;
  /** Avatar diameter in px. */
  size?: number;
  className?: string;
}) {
  const extra = members.length - max;
  return (
    <span className={`flex shrink-0 -space-x-1.5 ${className}`}>
      {members.slice(0, max).map((m) => (
        <span
          key={m.user_id}
          className="inline-block overflow-hidden rounded-full border border-sol-bg"
          style={{ height: size, width: size }}
        >
          <AvatarImg
            src={m.user_image}
            alt=""
            className="h-full w-full object-cover"
            fallback={
              <span
                className="flex h-full w-full items-center justify-center bg-sol-bg-highlight text-sol-text-muted"
                style={{ fontSize: Math.max(8, Math.round(size / 2)) }}
              >
                {(m.user_name || "?").charAt(0).toUpperCase()}
              </span>
            }
          />
        </span>
      ))}
      {extra > 0 && (
        <span
          className="inline-flex items-center justify-center rounded-full border border-sol-bg bg-sol-bg-highlight text-sol-text-muted"
          style={{ height: size, width: size, fontSize: Math.max(8, Math.round(size / 2)) }}
        >
          +{extra}
        </span>
      )}
    </span>
  );
}

// "Someone is in here" — the live-room affordance for channel rows and
// session headers. Renders nothing while the room is empty (rooms are keys,
// not entities; an empty room does not exist), a facepile + join otherwise.
// Occupancy rows arrive via useCallSync/getRoomOccupancy for every key the
// screen currently shows.
export function OccupancyChip({
  roomKey,
  className = "",
  compact = false,
}: {
  roomKey: string;
  className?: string;
  /** Header-chip scale — see HuddleButton. */
  compact?: boolean;
}) {
  const s = useTrackedStore([
    (st: any) => roomRoster(st, roomKey),
    (st: any) => st.call.roomKey === roomKey,
  ]);
  // A burst joins a room exactly the way a huddle does, so without this the DM
  // header put a violet "in huddle" chip on a three-second voice message, six
  // inches from the face row already showing who is talking. The row is the
  // one that knows what is happening (lib/faces/faceRow roomHeldAsBurst), so
  // this stands down while the room is held as a burst and comes back the
  // moment the row's links say it became a call.
  const burst = useFaceRowSelect(useCallback((row: FaceRow) => roomHeldAsBurst(roomKey, row), [roomKey]));
  const roster = roomRoster(s, roomKey);
  const inThisRoom = s.call.roomKey === roomKey;
  if (roster.length === 0) return null;
  if (burst) return null;

  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        void joinCall(roomKey, { intent: "deliberate" });
      }}
      className={`flex items-center gap-1.5 rounded-full border px-2 py-0.5 transition-colors ${compact ? "text-meta font-medium" : "text-xs"} ${
        inThisRoom
          ? "border-sol-violet/50 bg-sol-violet/20 text-sol-violet hover:bg-sol-violet/25"
          : "border-sol-violet/30 bg-sol-violet/10 text-sol-violet hover:bg-sol-violet/20"
      } ${className} modern:h-6 modern:rounded-control modern:py-0`}
      title={
        inThisRoom
          ? "Show the huddle window"
          : `${roster.map((m) => m.user_name).join(", ")} — join the huddle`
      }
    >
      <Headphones className="h-3 w-3" />
      <Facepile members={roster} size={16} />
      <span className="cq-sq2">{inThisRoom ? "in huddle" : "join"}</span>
    </button>
  );
}

// The "start a huddle here" button for anything with a room: shows the chip
// when the room is live, a quiet start affordance otherwise. Hidden entirely
// when calling isn't configured. `ring` names people to ring the moment the
// room opens; `anchorTitle` is the ring toast's "about:" line.
//
// The empty room is an affordance, not information, so at header scale it is
// the headphones alone — the same shape mobile's button has always had, and
// one less word competing with the pills that do carry information. The
// occupied state keeps its faces and its verb: who is in there IS the news.
export function HuddleButton({
  roomKey,
  ring,
  anchorTitle,
  channelBuzz,
  hint,
  className = "",
  compact = false,
}: {
  roomKey: string;
  ring?: string[];
  anchorTitle?: string;
  /** For a channel: who its buzz reaches (lib/calls/huddleStart). */
  channelBuzz?: ChannelBuzz;
  /** What this room's huddle is for, when it is more than "talk here" — the
   *  session room says the agent listens. */
  hint?: string;
  className?: string;
  /** Header-chip scale (10px, soft border) to sit flush with the other
   *  conversation-header pills; the chat page keeps the larger default. */
  compact?: boolean;
}) {
  const enabled = useCallsAvailable();
  const t = useT();
  const presence = useInboxStore((st) => roomPresence(st, roomKey));
  const lost = useInboxStore((st) => !st.callFeed.caughtUp);
  const isChannel = parseRoomKey(roomKey)?.kind === "channel";
  if (!enabled) return null;
  if (presence === "live") return <OccupancyChip roomKey={roomKey} className={className} compact={compact} />;
  // Not knowing is not an empty room: a start offered here opened a "new call"
  // over a running one. The button waits for the answer and says why.
  const unknown = presence === "unknown";
  const label = unknown
    ? lost
      ? t("Reconnecting. A huddle may be live here")
      : t("Checking for a live huddle")
    : hint ??
    (isChannel
      ? channelBuzz?.wholeTeam
        ? "Start a huddle and buzz the whole team"
        : "Start a huddle and buzz everyone in the channel"
      : ring?.length
        ? `Start a huddle and ring ${ring.length === 1 ? "them" : "everyone here"}`
        : "Start a huddle here — teammates see it and can join");
  return (
    <button
      type="button"
      data-huddle-idle
      data-room-unknown={unknown || undefined}
      disabled={unknown || (isChannel && channelBuzz === undefined)}
      onClick={(e) => {
        e.stopPropagation();
        requestHuddleStart({ roomKey, toUserIds: ring, anchorTitle, ringChannel: isChannel, channelBuzz, hint });
      }}
      className={`flex items-center gap-1 rounded-full border text-sol-text-dim transition-colors hover:border-sol-violet/40 hover:text-sol-violet disabled:opacity-50 ${compact ? "border-sol-border/40 px-1.5 py-1 text-meta font-medium" : "border-sol-border px-2 py-0.5 text-xs"} ${className} modern:h-6 modern:rounded-control modern:py-0`}
      title={label}
      aria-label={label}
    >
      <Headphones className="h-3 w-3" />
      {unknown && lost ? <span>{t("Reconnecting")}</span> : !compact && <span>{ring?.length ? "Ring" : "Huddle"}</span>}
    </button>
  );
}

const NO_NAMES: string[] = [];

// The huddle button, and beside it a chip that appears only while a guest
// is at this room's door on the viewer's link with nobody in the room
// (useGuestsWaiting): starting the huddle is how they get let in, so the chip
// opens the same start dialog. Making a guest link lives in that dialog too;
// the header at rest shows the huddle button alone, and nothing moves under
// the pointer.
export function HuddleWithGuest({ className = "", ...huddle }: Parameters<typeof HuddleButton>[0]) {
  const enabled = useCallsAvailable();
  if (!enabled) return null;
  return (
    <span className={`inline-flex items-center gap-1 ${className}`}>
      <HuddleButton {...huddle} />
      <GuestsWaitingChip {...huddle} />
    </span>
  );
}

// Mounted only while somebody is at some door (a scalar read), so a header
// button at rest never subscribes to the face row.
function GuestsWaitingChip(props: Parameters<typeof HuddleButton>[0]) {
  const anyWaiting = useInboxStore((st: any) => (st.guestsWaiting?.length ?? 0) > 0);
  return anyWaiting ? <GuestsWaitingAtDoor {...props} /> : null;
}

function GuestsWaitingAtDoor({ roomKey, ring, anchorTitle, channelBuzz, hint, compact }: Parameters<typeof HuddleButton>[0]) {
  const waiting = useGuestsWaiting().find((r) => r.roomKey === roomKey)?.names ?? NO_NAMES;
  if (waiting.length === 0) return null;
  const line = `${guestDisplayName(waiting[0])}${waiting.length > 1 ? ` and ${waiting.length - 1} more` : ""} ${waiting.length > 1 ? "are" : "is"} waiting to join. Start the huddle to let them in`;
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        requestHuddleStart({ roomKey, toUserIds: ring, anchorTitle, ringChannel: parseRoomKey(roomKey)?.kind === "channel", channelBuzz, hint });
      }}
      className={`relative flex items-center gap-1 rounded-full border border-sol-yellow/40 text-sol-yellow transition-colors hover:bg-sol-yellow/10 ${compact ? "px-1.5 py-1 text-meta font-medium" : "px-2 py-0.5 text-xs"} modern:h-6 modern:rounded-control modern:py-0`}
      title={line}
      aria-label={line}
    >
      <Link2 className="h-3 w-3" />
      {compact ? (
        <span className="absolute -right-0.5 -top-0.5 h-1.5 w-1.5 animate-pulse rounded-full bg-sol-yellow motion-reduce:animate-none" aria-hidden />
      ) : (
        <span>{waiting.length} waiting</span>
      )}
    </button>
  );
}

// Session headers: the room of one conversation, and the one room where the
// agent is listening — a session huddle transcribes into its own session live
// (transcripts.start seeds the route), so the tooltip says so.
export function SessionHuddleButton({ conversationId }: { conversationId: string }) {
  return (
    <HuddleWithGuest
      roomKey={sessionRoomKey(conversationId)}
      hint="Talk to this session — what you say reaches the agent as you speak"
      compact
    />
  );
}
