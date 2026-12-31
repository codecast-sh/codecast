import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useDesktopWindowRole } from "../../hooks/useDesktopWindowRole";
import { useTrackedStore } from "../../store/inboxStore";
import { useWalkieStatus } from "../../hooks/useWalkie";
import { useFaceRow } from "../../hooks/useFaceRow";
import { callRoomOf } from "../../lib/faces/faceRow";
import { useCallsAvailable } from "../../lib/teamFeatures";
import { CallStage } from "./CallStage";
import { FloatingFaceRow } from "../faces/FaceRow";
import { CallChatChip } from "./CallChatChip";
import { markSharesSeen } from "../../lib/calls/shareNotice";
import { ShareNoticeChip } from "./ShareNoticeChip";
import { CallCardRecordingMark } from "./RoomRecording";
import { useFrameRelay } from "./useFrameRelay";
import { EngagementCard } from "../faces/EngagementCard";
import { PeoplePanel } from "../people/PeoplePanel";
import { voiceHostView } from "../../lib/calls/voiceHostView";
import { soundCallRing } from "../../lib/sounds";
import { CALL_RING_PERIOD_MS } from "@codecast/shared/contracts";
import { acceptInvite, getCallTiles, subscribeCallTiles, takeOverCall } from "../../lib/calls/callManager";
import { onHostExpand, publishVoiceMirror, runVoiceCommand, walkieHoldsRoom } from "../../lib/calls/walkie";
import { callWindowReport } from "../../lib/calls/callHandoff";
import { TOASTLESS_WINDOW_CLASS } from "../../lib/calls/sayRefusal";
import { getScribeStatus, subscribeScribe } from "../../lib/calls/transcription";
import {
  declareVoiceHost,
  onCallPanelOpen,
  onCallPanelShow,
  onCallRingAccept,
  onVoiceCommand,
  reportCallPanelState,
  setCallWindowContentSize,
  setCallWindowDragging,
  setCallWindowInteractive,
  setCallWindowSize,
  setRingAttention,
  showCallPanel,
  voiceShapeForCallSize,
  type CallWindowSize,
  type VoiceWindowShape, DOCK_FACES_TITLE, navigateMainWindow, useFacesFloating } from "../../lib/desktop";
import "./voiceHost.css";
import { objectHref, personRefOf } from "../../lib/entityLinks";

/**
 * The voice host: the one window that holds the microphone, in every shape.
 *
 * ── What this IS ──────────────────────────────────────────────────────────
 * The persistent call panel window on a shell that keeps one. It is built at
 * boot, hidden, and it never goes away: the walkie's ear lives here (this is
 * the window the door elects), so a teammate's burst plays here, this
 * person's burst is spoken here, and a call, however it starts, joins here.
 * Every other window is a remote for it.
 *
 * ── One row, one shape ────────────────────────────────────────────────────
 * Presence, a burst, a ring and a call are the same row of faces in
 * different states (lib/faces/faceRow), so this window has one shape for
 * all of them: the float, the row and its card over the work, anchored to
 * one corner the shell remembers. What is happening changes what the row
 * draws; it never changes where the window is. The stage is the expanded
 * call and opens only on an explicit expand; the wall is the buddy list.
 * lib/calls/voiceHostView says which, and when the float is up at all: the
 * header shows the same row while the app is in front, so the float shows
 * only for something happening while the app is behind another window, or
 * for as long as the person keeps it popped out.
 *
 * ── The three things it says to the shell ─────────────────────────────────
 * Its shape, whenever the derivation changes. What room it hosts, so every
 * other window knows the call lives here. And, once, that it is the host:
 * from then on rooms arrive as commands rather than in the URL.
 */
export function VoiceHostPanel({ urlRoom, params }: { urlRoom: string | null; params: URLSearchParams }) {
  const role = useDesktopWindowRole();
  const walkie = useWalkieStatus();
  const row = useFaceRow();
  const callsEnabled = useCallsAvailable();
  const s = useTrackedStore([
    (st: any) => st.call.phase,
    (st: any) => st.call.roomKey,
    (st: any) => st.call.muted,
    (st: any) => st.call.camera,
    (st: any) => st.call.sharing,
    (st: any) => st.call.micDenied,
    (st: any) => st.call.stalled,
    (st: any) => st.call.error,
    (st: any) => st.call.left,
    // The rings, as their ids: the sound is keyed by the invite it is for.
    (st: any) => (st.myCalls?.incoming ?? []).map((i: any) => i._id).join("|"),
    (st: any) => st.currentUser?._id,
    (st: any) => st.currentUser?.status === "busy",
  ]);
  const call = s.call;
  const viewerId = s.currentUser?._id ? String(s.currentUser._id) : "";
  // The other windows' circles show the people on this call: the host paints
  // its cameras for them while a room is up (lib/calls/videoFrames).
  useFrameRelay(call.phase !== "idle");

  // The stage, opened by the person: the elsewhere pill, an opener that
  // asked for the stage (a room in the URL with no other size named, the
  // older way in). Never by a burst becoming a call, which is the row
  // changing state. Put away by the stage's own X, and forgotten when the
  // call ENDS: only on that transition, because an expand can arrive a
  // moment before the join lands and must survive the idle it arrives in.
  const [expanded, setExpanded] = useState(
    () => !!urlRoom && params.get("ring") !== "1" && !params.get("size"),
  );
  const lastPhase = useRef(call.phase);
  if (lastPhase.current !== call.phase) {
    if (call.phase === "idle" && expanded) setExpanded(false);
    lastPhase.current = call.phase;
  }
  // Shrink: the stage folds back into the row, and the view decides where
  // the row is (the float, or the header in the app: voiceHostView).
  const shrink = useCallback(() => setExpanded(false), []);
  const expand = useCallback(() => setExpanded(true), []);
  // Each explicit expand also RAISES the window. Expanding a stage that is
  // already open changes no state, so without this a stage left behind the
  // app stayed there and the button read as dead.
  const [raised, setRaised] = useState(0);
  // The float's Hide: away for this engagement, back for the next. A row
  // the person popped out is docked back in the header instead.
  const [dismissed, setDismissed] = useState(false);
  const floating = useFacesFloating();
  // DOCKED, UNTIL THE APP HAS THEM. The click that docks the row (the
  // float's Dock) focuses this window, not the app, so a call in progress
  // read as "something is happening while the app is behind" and the float
  // stayed up under the pointer that had just put it away. Docking holds the
  // float down until an app window has focus, from either window it came;
  // after that the ordinary rule is back, and leaving the app mid-call
  // brings the faces up over the work again.
  const [docking, setDocking] = useState(false);
  const wasFloating = useRef(floating.floating);
  if (wasFloating.current !== floating.floating) {
    if (wasFloating.current && !floating.floating && !role.appFocused) setDocking(true);
    wasFloating.current = floating.floating;
  }
  useWatchEffect(() => {
    if (role.appFocused && docking) setDocking(false);
  }, [role.appFocused, docking]);
  const closeFloat = useCallback(() => {
    if (floating.floating) floating.setFloating(false);
    else setDismissed(true);
  }, [floating]);
  // An opener's size still speaks the legacy call sizes; the stage stays the
  // stage and every other size is the float.
  const applySize = useCallback((size: CallWindowSize) => {
    setExpanded(voiceShapeForCallSize(size) === "panel");
  }, []);

  // ── The ways a room reaches this window ───────────────────────────────────
  //
  // Three, and one guard across them: an accept and a takeover are two routes
  // to one join, and both running would be a second join of a room this
  // window is already in. The guard is per room, because this window lives
  // through many calls.
  const joining = useRef<string | null>(null);
  const claim = (room: string) => {
    if (joining.current === room) return false;
    joining.current = room;
    return true;
  };
  useWatchEffect(() => {
    if (call.phase === "idle") joining.current = null;
  }, [call.phase]);

  const inCall = call.phase !== "idle" && !!call.roomKey;
  // THE CALL THE ROW SHOWS, wherever it lives. The row draws a live card
  // from this window's call, the walkie's room, or a seat the server lists
  // (a call held by another window, a browser tab, another machine), so
  // what the float offers for the call (Open, the chat, the recording mark)
  // follows the row, not this window's slice: a live card with no way to
  // open it is the float lying about what it can do.
  const rowCall = callRoomOf(row);
  // Open takes the person to the call full size: this window's stage when
  // the call is here; the window that holds it, raised by the shell; and a
  // call held nowhere on this machine comes here, onto the stage.
  const openCall = useCallback(() => {
    if (inCall) {
      expand();
      setRaised((n) => n + 1);
      return;
    }
    void (async () => {
      if (await showCallPanel()) return;
      if (!rowCall || !claim(rowCall)) return;
      expand();
      await takeOverCall({ roomKey: rowCall, mic: !call.muted, camera: false });
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- claim reads a ref
  }, [inCall, rowCall, call.muted, expand]);
  // The expand command lands in a listener registered once, at mount.
  const openCallRef = useRef(openCall);
  openCallRef.current = openCall;
  const ringIn = row.card.kind === "ring-in" ? row.card : null;
  const view: VoiceWindowShape = voiceHostView({
    engaged: row.me !== null,
    inCall,
    expanded,
    floating: role.facesOverlay,
    appFocused: role.appFocused,
    wallWanted: role.peopleWall,
    dismissed: dismissed || docking,
  });
  const engaged = row.me !== null;
  useWatchEffect(() => {
    if (!engaged && dismissed) setDismissed(false);
  }, [engaged]);

  // The ring, sounded from here: one cycle per period, louder each of the
  // first three, until the invite goes (answered anywhere, declined,
  // cancelled by the caller, or expired). Busy is a silent ring: the card is
  // up, the sound is not. And the dock bounces for as long as the ring is.
  const quiet = s.currentUser?.status === "busy";
  const invite: any = ringIn
    ? (s.myCalls?.incoming ?? []).find((r: any) => r.room_key === ringIn.roomKey && String(r.from_user) === ringIn.from)
    : null;
  const inviteId = invite ? String(invite._id) : null;
  useWatchEffect(() => {
    if (!inviteId) return;
    setRingAttention(true);
    let t: ReturnType<typeof setInterval> | null = null;
    if (!quiet) {
      let cycle = 0;
      soundCallRing(cycle, inviteId);
      t = setInterval(() => soundCallRing(++cycle, inviteId), CALL_RING_PERIOD_MS);
    }
    return () => {
      if (t) clearInterval(t);
      setRingAttention(false);
    };
  }, [inviteId, quiet]);

  // The shape, told to the shell whenever the derivation moves. The shell
  // reveals and hides the window to match; this component never asks for
  // either by name. A build that answers null has no shapes at all, and says
  // so once rather than leaving a window that silently never changes.
  //
  // A LAYOUT effect, deliberately. The float mounts in the same commit and
  // reports how big the window has to be from a passive effect
  // (useFloatingCircles), and React runs a child's passive effect before a
  // parent's, so from a plain effect here the size report reached the shell
  // FIRST, while the window was still in its previous shape. The shell
  // refuses a resize in the idle shape, so the report was dropped and the
  // row came up cut off in the seed sized window until a hover re-sent it.
  // Layout effects run before every passive effect, parent or child, so the
  // ask is on the wire before the report.
  //
  // A raise re-sends the stage, which a current shell brings to the front.
  // A shell from before that only fronts it through showCallPanel, for a room
  // this window has reported, so a raise asks that too.
  const warned = useRef(false);
  useLayoutEffect(() => {
    void setCallWindowSize(view).then((landed) => {
      if (landed || warned.current) return;
      warned.current = true;
      toast("The desktop app needs an update for the call window's shapes");
    });
    if (raised && view === "panel") void showCallPanel();
  }, [view, raised]);

  // Toasts are the app's and the stage's; a row floating over somebody's
  // editor is no place for one (voiceHost.css reads the class).
  useWatchEffect(() => {
    if (view === "panel") return;
    document.documentElement.classList.add(TOASTLESS_WINDOW_CLASS);
    return () => document.documentElement.classList.remove(TOASTLESS_WINDOW_CLASS);
  }, [view]);

  useMountEffect(() => {
    // 1. A room in the URL: the shell built this window onto it, the older
    //    way, before this page could declare itself. Taken over exactly as the
    //    per-call panel did, with the state the person was already in.
    if (urlRoom && params.get("ring") !== "1" && claim(urlRoom)) {
      void takeOverCall({
        roomKey: urlRoom,
        mic: params.get("mic") === "1",
        camera: params.get("cam") === "1",
        scribe: params.get("scribe") === "1",
      });
    }
    // 2. A room handed over as a command: an opener in another window, or an
    //    answered ring on its way (the accept follows and is what joins). An
    //    opener that asked for the stage gets the stage; one that asked for
    //    the float, or did not say, gets the row.
    onCallPanelOpen((payload) => {
      if (!payload?.room) return;
      if (payload.size) applySize(payload.size);
      if (payload.ring) return;
      if (!claim(payload.room)) return;
      void takeOverCall({
        roomKey: payload.room,
        mic: !!payload.mic,
        camera: !!payload.camera,
        scribe: !!payload.scribe,
      });
    });
    // 3. The ring window answered (an older shell's). The accept is what
    //    takes the seat.
    onCallRingAccept(({ inviteId, roomKey }) => {
      if (!inviteId || !roomKey || !claim(roomKey)) return;
      void acceptInvite(inviteId, roomKey);
    });
    // And every gesture from every other window: a press, a join, a hang-up.
    // None of them opens the stage: the row shows the call where the person
    // is, and the stage waits for an explicit expand.
    onVoiceCommand(({ cmd, args }) => {
      void runVoiceCommand(cmd, args);
    });
    // The elsewhere pill, through the shell, which raises the window itself.
    onCallPanelShow(expand);
    // Expand, from any window's call card: what the float's own Expand does.
    onHostExpand(() => openCallRef.current());
    // Listeners first, then the declaration: from here rooms are commands.
    declareVoiceHost();
  });

  // ── What the other windows are told ───────────────────────────────────────
  //
  // The room this window hosts, so the rest of the app shows "in a huddle in
  // another window" and raises this one on a click. A seat the walkie holds,
  // a burst being spoken or heard, is not a huddle, and is not reported as
  // one: the row is already the whole of what there is to see.
  const scribe = useSyncExternalStore(subscribeScribe, getScribeStatus, getScribeStatus).active;
  const hostedRoom = walkieHoldsRoom(walkie, call.roomKey) ? null : call.roomKey;
  useWatchEffect(() => {
    reportCallPanelState(
      callWindowReport({ roomKey: hostedRoom, windowRoom: null, muted: call.muted, camera: call.camera, scribe }),
    );
  }, [hostedRoom, call.muted, call.camera, scribe]);

  // And the mirror: the walkie's engine publishes on its own moves, but a
  // mute, a camera or the speaker list moves the call slice without the
  // walkie noticing, and a remote's face row draws all three. The tiles are
  // who has a camera up, which the header draws as video.
  const tiles = useSyncExternalStore(subscribeCallTiles, getCallTiles, getCallTiles);
  useWatchEffect(() => {
    publishVoiceMirror();
  }, [call.phase, call.roomKey, call.muted, call.camera, call.micDenied, call.stalled, call.error, call.speaking, call.onOtherDevice, call.left, tiles]);

  if (view === "panel") {
    markSharesSeen(tiles);
    return (
      <>
        <CallStage panel onShrink={shrink} />
        {/* A ring during a call: the row's card, over the stage where the
            person is. Nothing else in the app draws it while a host exists. */}
        {ringIn && (
          <div className="dark voice-stage-ring">
            <EngagementCard card={row.card} density="float" />
          </div>
        )}
      </>
    );
  }
  if (view === "wall") {
    return (
      <div className="voice-wall-window">
        <PeoplePanel host callBehind={inCall} onShowCall={openCall} />
      </div>
    );
  }
  if (view === "float") {
    return (
      <div className="dark voice-float-window">
        <FloatingFaceRow
          row={row}
          viewerId={viewerId}
          callsEnabled={callsEnabled}
          bridge={CALL_WINDOW_BRIDGE}
          // The profile opens where the work is: the main window, raised.
          onOpenProfile={(m) => navigateMainWindow(objectHref("person", personRefOf(m)))}
          chrome={{
            onExpand: openCall,
            onClose: closeFloat,
            closeWord: floating.floating ? "Dock" : "Hide",
            closeTitle: floating.floating ? DOCK_FACES_TITLE : "Hide the faces until the next call or voice",
            docks: floating.floating,
          }}
        >
          {row.card.kind !== "none" && (
            <EngagementCard
              card={row.card}
              density="float"
              accessory={
                (inCall || !!rowCall) && (
                  <>
                    {/* The float is what a person in another app sees of the
                        call: the mark says who is recording, in words, when a
                        run starts. */}
                    <CallCardRecordingMark tell />
                    {/* The tiles are this window's call: a float drawing a
                        call another window holds has none to tell about. */}
                    {inCall && <ShareNoticeChip tiles={tiles} onOpen={openCall} />}
                    <CallChatChip onOpen={openCall} />
                  </>
                )
              }
            />
          )}
        </FloatingFaceRow>
      </div>
    );
  }
  return null;
}

// The call window's own switches, for the float drawn inside it.
const CALL_WINDOW_BRIDGE = {
  setInteractive: setCallWindowInteractive,
  setContentSize: setCallWindowContentSize,
  setDragging: setCallWindowDragging,
};
