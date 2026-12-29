// What the walkie says about itself, to every surface and across windows.

export type WalkieSending = {
  channelId: string;
  roomKey: string;
  /** The row id the bubble is painted under until the server row supersedes it. */
  clientId: string;
  /** Null until chat.startVoiceBurst answers; the bubble exists either way. */
  messageId: string | null;
  startedAt: number;
  /** The recorder and the recognizer are running on a live microphone: every
   *  word from here on is being KEPT, whatever the room is doing. What a
   *  push-to-talk key should light on — true within a tenth of a second of the
   *  press, because nothing but getUserMedia precedes it. */
  live: boolean;
  /** The track reached the room, so a teammate at their desk hears this as it
   *  is spoken. Later than `live` by 1.0s warm and 12.7s cold — a gap that
   *  costs immediacy and never words, because everything said in it is still
   *  recorded, transcribed, and landed in the message. */
  heardLive: boolean;
  /** When `heardLive` became true; null until then. */
  openAt: number | null;
  transcript: string;
};

export type WalkieIncoming = {
  channelId: string;
  messageId: string;
  roomKey: string;
  fromUserId: string;
  fromName: string;
  /** When the sender's key went down, by the server's clock. Carried because
   *  it is the only thing that can bound a hot listen: the row stops changing
   *  the moment it starts, so age is the one fact that keeps moving. */
  createdAt: number;
};

/**
 * WHAT THE ROOM IS. Three answers, and they are the whole state machine:
 *
 *   burst   — this client's key is down, or the seat is still held open after
 *             it came up in case an answer arrives.
 *   listen  — a teammate's burst is playing here, or the seat is still held
 *             open after it ended.
 *   call    — somebody stepped in on purpose. Mine (joinWalkieLive) or theirs
 *             (a walkie_joined_at stamp landing on the roster).
 *
 * `call` is STICKY for as long as the room lasts: a burst spoken into a room
 * that is already a call stays a call. That is what makes hold-to-reply inside
 * a huddle a non-event rather than a thing to defend against — the walkie is a
 * guest there, implied by the mode rather than recorded in a field of its own.
 */
export type WalkieRoomMode = "burst" | "listen" | "call";

export type WalkieLiveRoom = {
  key: string;
  mode: WalkieRoomMode;
  /** When this client's involvement with this room began, steady across a
   *  change of mode. It is what tells a fresh join stamp from one a browser
   *  that died left behind. */
  since: number;
};

export type WalkieStatus = {
  /** What this client is transmitting right now. */
  sending: WalkieSending | null;
  /** The teammate this client is currently listening to, live. */
  incoming: WalkieIncoming | null;
  /**
   * THE ROOM THE WALKIE IS IN, and the only thing that decides which surface is
   * on screen. Non-null from the instant of a press — before getUserMedia
   * answers, let alone the room — until the seat is genuinely handed back, so a
   * tick in which this client is seated and nothing owns the room is now
   * unrepresentable rather than defended (ct-46031).
   */
  liveRoom: WalkieLiveRoom | null;
  /** Why push-to-talk cannot be used; null when it can. `recorded`: the room
   *  is being recorded and this client is not sitting in it, so a burst
   *  would put a voice in the video that never saw the notice. */
  unavailable: null | "another-call" | "not-ready" | "recorded";
  /** True when holding the key would answer someone — the reply affordance. */
  canReply: boolean;
  /**
   * Whether live words are coming back from the recognizer, for the most recent
   * burst. A DOWN RECOGNIZER IS NOT A FAILED BURST: the audio still records,
   * the message still lands, and the server transcribes it afterwards — so a
   * surface can say "recording, no live words" instead of showing an empty
   * transcript that reads as silence. It describes the last burst rather than
   * the moment, and the next press resets it.
   */
  asr: "live" | "unavailable";
  error: string | null;
};
