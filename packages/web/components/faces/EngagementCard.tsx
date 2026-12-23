import { useInboxStore } from "../../store/inboxStore";
import { tActive } from "@codecast/shared/i18n";
import { CALL_OVER } from "../../lib/calls/joinRetry";
import { ENGINE_CARD_ACTIONS, sentence, type CardActions, type Incoming, type Live, type RingIn, type RingOut } from "../../lib/faces/cardActions";
// THE ENGAGEMENT CARD: the one transient control card the row needs (pl-756 F2).
//
// The model (lib/faces/faceRow) decides WHICH card is up and what it says:
// a teammate's burst playing (incoming: talk back, join live, snooze), my own
// talk or call (live: end, mute, and what the roster says about whether they
// hear me), somebody stepping in (the joined notice, same controls), a ring
// arriving (answer, decline) or a ring going out (cancel). This component draws
// that card and nothing else: no store read decides a word here, and the
// buttons hand the card back to an action so a test can watch what a press
// asks for without an engine under it.
//
// It is ONE LINE under the faces: a dot in the moment's tone, a plain
// sentence, and the buttons beside it. The strip it replaced shouted in a
// corner; a card that hangs from the header has the faces to say who, so it
// says what in one breath. The tones and button names are the strip's
// (calls/walkie.css) and the ring card's (calls/ringCard.css), compacted in
// faceRow.css, so a colour still means what it meant.
import { Lock, MicOff, Mic, Phone, PhoneOff, Video, VideoOff } from "lucide-react";
import type { FaceCard } from "../../lib/faces/faceRow";
import type { FaceDensity } from "../../lib/faces/layout";
import { WalkiePttButton } from "../calls/WalkiePtt";
import { CardReactionButton } from "./FaceReactions";
import { firstName } from "../calls/speakers";
import "../calls/walkie.css";
import "../calls/ringCard.css";
import "./faceRow.css";

/** The strip's edge for a stage: warm while my voice goes out, cool while
 *  theirs comes in, both for both, and the call's violet for a line held
 *  open (ON THE LINE), the colour of the seats above it. */
function edgeOf(stage: string | undefined): string {
  switch (stage) {
    case "recording":
    case "live":
    case "opening":
    case "dropped":
      return "walkie-strip-live walkie-strip-tx";
    case "locked":
      return "walkie-strip-live walkie-strip-call";
    case "incoming":
      return "walkie-strip-live walkie-strip-rx";
    case "both":
      return "walkie-strip-live walkie-strip-tx walkie-strip-rx";
    case "mic-off":
      return "walkie-strip-denied";
    default:
      return "";
  }
}

/** "ON THE LINE · MUTED" as a sentence: "On the line · muted". The words
 *  module shouts for the retired corner strip; the row's card is one quiet
 *  line under the faces. */

/** The one line: a dot in the stage's tone, the stage as a sentence, who
 *  with, and what the roster says about who hears me. Nothing under it: the
 *  buttons beside it are the instruction. */
function Line({
  stage,
  children,
  hearing,
  title,
}: {
  stage: string;
  children: React.ReactNode;
  title?: string;
  hearing?: Extract<FaceCard, { kind: "live" }>["hearing"];
}) {
  return (
    <div className={`walkie-stage walkie-stage-${stage}`} role="status" aria-live="polite" title={title}>
      <span className="walkie-stage-dot" aria-hidden="true" />
      <span className="engagement-card-words">
        {children}
        {hearing && (
          <span className="engagement-card-hearing" data-hearing={hearing.state} title={hearing.text}>
            {" · "}
            {HEARING_SHORT[hearing.state]}
          </span>
        )}
      </span>
    </div>
  );
}

/** What the roster says about who hears me, in the strip's few words: the
 *  line already names the person, so the verdict drops the name (the whole
 *  sentence is the tooltip). */
const HEARING_SHORT: Record<NonNullable<Extract<FaceCard, { kind: "live" }>["hearing"]>["state"], string> = {
  hears: "hears you",
  unheard: "not listening, gets it later",
  away: "away, gets it later",
  busy: "busy, gets it later",
};

/** A person's first name for the strip; a room's name ("#design") whole. */
function shortName(name: string): string {
  return name.startsWith("#") ? name : firstName(name) || name;
}

/** The stage's own words: "Talking with Ann", "On the line · muted with Ann";
 *  a bare stage (open, incoming) names the person in its hint instead. On a
 *  call the strip sits on the track beside the faces it is about, so it is
 *  one word ("Live", "Talking"): the faces already say who, and the whole
 *  sentence is the tooltip. */
function Stage({
  words,
  name,
  hearing,
  muteButton = false,
  onTrack = false,
}: {
  words: { stage: string; badge: string; hint: string };
  name: string;
  hearing?: Extract<FaceCard, { kind: "live" }>["hearing"];
  /** A mute button beside the line already says "muted" in red: the badge
   *  does not say it twice, and the name keeps its room. */
  muteButton?: boolean;
  /** Beside the faces on the call's track: the stage alone, no name. */
  onTrack?: boolean;
}) {
  const bare = words.stage === "open" || words.stage === "incoming";
  const said = muteButton ? sentence(words.badge).replace(/ · muted$/, "") : sentence(words.badge);
  const badge = onTrack ? said.replace(/^On the line/, "Live") : said;
  return (
    <Line stage={words.stage} hearing={hearing} title={onTrack ? words.hint : undefined}>
      {bare ? (
        <span className="walkie-strip-hint">{words.stage === "incoming" ? `${shortName(name)} is talking to you` : words.hint}</span>
      ) : (
        <>
          <span className="walkie-stage-badge">{badge}</span>
          {!onTrack && <span className="walkie-stage-with">{` with ${shortName(name)}`}</span>}
        </>
      )}
    </Line>
  );
}

/** The mic and the camera as two switches on one small plate, then End. A
 *  switch is its icon: struck through and dimmed when off, lit when on, with
 *  its word in the tooltip and for a reader. */
function LiveControls({ card, actions, accessory, react }: { card: Live; actions: CardActions; accessory?: React.ReactNode; react?: boolean }) {
  return (
    <div className="walkie-strip-actions">
      {accessory}
      {card.kind === "live" && card.callTo && (
        <button
          type="button"
          className="walkie-strip-join"
          data-card-action="call"
          title="Call: ring them and keep the line open"
          onClick={() => actions.call(card)}
        >
          <Phone className="h-3.5 w-3.5" />
          Call
        </button>
      )}
      {(card.mute || card.camera || react) && (
        <span className="engagement-card-toggles" role="group" aria-label="Microphone, camera and reactions">
          {card.mute && (
            <button
              type="button"
              className={`engagement-card-toggle walkie-strip-mute${card.muted ? " walkie-strip-mute-on is-off" : ""}`}
              data-card-action="mute"
              aria-pressed={!card.muted}
              aria-label={card.muted ? "Unmute" : "Mute"}
              title={card.muted ? "Unmute: they hear you again" : "Mute: they stop hearing you"}
              onClick={() => actions.mute(card)}
            >
              {card.muted ? <MicOff className="h-3.5 w-3.5" /> : <Mic className="h-3.5 w-3.5" />}
            </button>
          )}
          {card.camera && (
            <button
              type="button"
              className={`engagement-card-toggle walkie-strip-camera${card.cameraOn ? "" : " is-off"}`}
              data-card-action="camera"
              aria-pressed={card.cameraOn}
              aria-label={card.cameraOn ? "Turn the camera off" : "Turn the camera on"}
              title={card.cameraOn ? "Camera off: they see your picture" : "Camera on: they see you"}
              onClick={() => actions.camera(card)}
            >
              {card.cameraOn ? <Video className="h-3.5 w-3.5" /> : <VideoOff className="h-3.5 w-3.5" />}
            </button>
          )}
          {react && <CardReactionButton />}
        </span>
      )}
      <button
        type="button"
        className="walkie-strip-end"
        data-card-action="end"
        aria-label="Leave"
        title="Leave: the call goes on for everyone else"
        onClick={() => actions.end(card)}
      >
        <PhoneOff className="h-3.5 w-3.5" />
        <span className="walkie-strip-end-label">Leave</span>
      </button>
    </div>
  );
}

export function EngagementCard({
  card,
  density,
  actions = ENGINE_CARD_ACTIONS,
  accessory,
}: {
  card: FaceCard;
  density: FaceDensity;
  actions?: CardActions;
  /** The host's own control on a call's card, first in its row (the float's
   *  chat count). The card draws it; the host decides what it is. */
  accessory?: React.ReactNode;
}) {
  if (card.kind === "none") return null;
  const shell = (edge: string, body: React.ReactNode) => (
    <div className={`engagement-card walkie-strip ${edge}`.trim()} data-density={density} data-card={card.kind} data-chrome-hit>
      {body}
    </div>
  );

  switch (card.kind) {
    case "incoming":
      return shell(
        edgeOf(card.words.stage),
        <>
          <Stage words={card.words} name={card.name} />
          <div className="walkie-strip-actions">
            {card.reply && (
              <WalkiePttButton
                roomKey={card.roomKey}
                // At press time, never at render: the DM is opened only when a
                // burst is about to land in it.
                resolveChannelId={() => useInboxStore.getState().openDmChannel([card.from])}
                size="sm"
                label="Talk"
                title="Talk back: click to start, click again to stop"
              />
            )}
            {card.join && (
              <button type="button" className="walkie-strip-join" data-card-action="join" onClick={() => actions.join(card)}>
                Join live
              </button>
            )}
            {card.snooze && (
              <button type="button" className="walkie-strip-snooze" data-card-action="snooze" onClick={() => actions.snooze(card)} title="Snooze the walkie for an hour">
                Snooze
              </button>
            )}
          </div>
        </>,
      );

    case "live":
      if (card.failed) {
        return shell(
          "walkie-strip-live",
          <>
            <Line stage="failed" title={card.failed}>{card.failed}</Line>
            <div className="walkie-strip-actions">
              {card.failed !== CALL_OVER && (
                <button type="button" className="walkie-strip-join" data-card-action="retry" onClick={() => actions.retry(card)}>
                  {tActive("Try again")}
                </button>
              )}
              <button type="button" className="walkie-strip-snooze" data-card-action="dismiss" onClick={() => actions.end(card)}>
                {tActive("Dismiss")}
              </button>
            </div>
          </>,
        );
      }
      return shell(
        card.words ? edgeOf(card.words.stage) : "walkie-strip-live",
        <>
          {card.words ? (
            <Stage words={card.words} name={card.title} hearing={card.hearing} muteButton={card.mute} onTrack />
          ) : card.stalled ? (
            <Line stage="joining" title={tActive("Your connection is slow. The join keeps trying")}>{tActive("Slow connection, still trying")}</Line>
          ) : card.joining ? (
            <Line stage="joining">
              Joining <span className="engagement-card-title">{shortName(card.title)}</span>
            </Line>
          ) : (
            <Line stage="locked" hearing={card.hearing}>
              <span className="engagement-card-title">{shortName(card.title)}</span>
            </Line>
          )}
          {(card.private || card.locked) && (
            <span
              className="engagement-card-private"
              title={card.private ? "Private: only the people in it see it and can join" : "Locked: teammates knock to join"}
            >
              <Lock aria-hidden="true" />
              {card.private ? "private" : "locked"}
            </span>
          )}
          {/* Reactions ride with the mute switch: where I can be muted I am
              in a room with people, and a burst's own key stays its only
              control. They wait for the room, and the float has nowhere to
              open a tray (FaceReactions). */}
          <LiveControls card={card} actions={actions} accessory={accessory} react={density === "bar" && card.mute && !card.joining} />
        </>,
      );

    case "joined-notice":
      return shell(
        "walkie-strip-joined",
        <>
          <Line stage="locked">
            <span className="walkie-strip-headline-lead">{card.text}</span>
          </Line>
          <LiveControls card={card} actions={actions} accessory={accessory} react={density === "bar" && card.mute} />
        </>,
      );

    case "ring-in":
      return shell(
        "walkie-strip-live",
        <>
          <div className="ring-card-line" role="status" aria-live="polite">
            <span className="ring-card-dot" aria-hidden="true" />
            <span className="engagement-card-words">
              <span className="engagement-card-title">{shortName(card.name)}</span> is calling
            </span>
          </div>
          <div className="ring-card-actions">
            <button type="button" className="ring-card-decline" data-card-action="decline" onClick={() => actions.decline(card)}>
              Decline
            </button>
            <button type="button" className="ring-card-join" data-card-action="answer" onClick={() => actions.answer(card)}>
              Join
            </button>
          </div>
        </>,
      );

    case "other-device":
      return shell(
        "walkie-strip-live",
        <>
          <Line stage="locked">
            <span className="engagement-card-title">{shortName(card.title)}</span>
            <span className="walkie-strip-headline-lead"> on your other device</span>
          </Line>
          <div className="walkie-strip-actions">
            <button
              type="button"
              className="walkie-strip-join"
              data-card-action="move-here"
              title="Move the call to this device; your other device leaves it"
              onClick={() => actions.moveHere(card)}
            >
              Move here
            </button>
          </div>
        </>,
      );

    case "ring-out":
      return shell(
        "walkie-strip-live",
        <>
          <div className="ring-card-line" role="status" aria-live="polite">
            <span className="ring-card-dot" aria-hidden="true" />
            <span className="engagement-card-words">
              {card.stalled ? (
                tActive("Slow connection, still trying")
              ) : (
                <>
                  {card.status === "ringing" ? "Ringing" : sentence(card.status)} <span className="engagement-card-title">{shortName(card.name)}</span>
                </>
              )}
            </span>
          </div>
          <div className="ring-card-actions">
            <button type="button" className="ring-card-decline" data-card-action="cancel" onClick={() => actions.cancel(card)}>
              Cancel
            </button>
          </div>
        </>,
      );
  }
}
