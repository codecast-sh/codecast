// The phone's one Read aloud player: the shared controller (what plays when,
// the queue, one voice at a time) over the server's vendor voice, played with
// the audio player the app already ships (expo-audio). The clip is written to
// the cache folder only for as long as it plays (expo-file-system, which
// arrives with expo), then deleted. Both modules load through optionalNative:
// where either is missing the action is absent (readAloudAvailable) and a
// started read says so. There is no system voice here: that needs a native
// module an installed binary does not have (expo-speech).
import { api } from '@codecast/convex/convex/_generated/api';
import type { SpeakChunkResult } from '@codecast/shared/contracts/readAloud';
import { dictationRunning } from '@codecast/shared/contracts/dictation';
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudHost, type ReadAloudPlayback, type ReadAloudRequest, type ReadAloudState } from '@codecast/shared/contracts/readAloudPlayer';
import { getCallSnapshot } from '../calls/callManager';
import { getAudio, getFileSystem, readAloudAvailable, _resetReadAloudModulesForTests } from './available';
import { getRecorderSnapshot } from '../recorder';

type ConvexAction = { action: (fn: any, args: any) => Promise<any> };

/** The line shown when a huddle is on: a reply is never spoken over a call. */
export const READ_ALOUD_CALL_BUSY = 'Not during a huddle';
export const READ_ALOUD_NEEDS_UPDATE = 'Read aloud needs a newer app version';
/** A room recording holds the audio session: playing a clip would end it. */
export const READ_ALOUD_RECORDING_BUSY = 'Not while recording';
export const READ_ALOUD_DICTATING = 'Not while dictating';
/** A clip that never reports its end is let go after this long. */
const CLIP_LIMIT_MS = 5 * 60_000;

let clipSeq = 0;

function playClip(bytes: ArrayBuffer): ReadAloudPlayback {
  const a = getAudio();
  const fs = getFileSystem();
  if (!a || !fs) throw new Error(READ_ALOUD_NEEDS_UPDATE);
  // Setting the audio mode for playback ends a running recording: look again at the moment of playing.
  const busy = readAloudBusy();
  if (busy) throw new Error(busy);
  const file = new fs.File(fs.Paths.cache, `read-aloud-${Date.now()}-${++clipSeq}.mp3`);
  file.create({ overwrite: true });
  file.write(new Uint8Array(bytes));
  const player = a.createAudioPlayer({ uri: file.uri });
  let finish!: (err?: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = (err) => (err ? reject(err) : resolve());
  });
  let over = false;
  const sub = player.addListener('playbackStatusUpdate', (status) => {
    if (status.didJustFinish) end();
  });
  const limit = setTimeout(() => end(), CLIP_LIMIT_MS);
  function end(err?: Error) {
    if (over) return;
    over = true;
    clearTimeout(limit);
    try {
      sub.remove();
    } catch {}
    try {
      player.pause();
      player.remove();
    } catch {}
    try {
      file.delete();
    } catch {}
    finish(err);
  }
  void (async () => {
    try {
      await a.setAudioModeAsync({ playsInSilentMode: true });
      if (!over) player.play();
    } catch (e) {
      end(e instanceof Error ? e : new Error('Read aloud stopped'));
    }
  })();
  return { done, stop: () => end() };
}

/** A holder, not module state the shared guards track: one app, one player. */
const slot: { player: ReadAloud | null; convex: ConvexAction | null; conversationId: string | null; binds: number } = { player: null, convex: null, conversationId: null, binds: 0 };

const host: ReadAloudHost = {
  fetchChunk: async (messageId, chunk): Promise<SpeakChunkResult> => {
    const c = slot.convex;
    const busy = readAloudBusy();
    if (busy) return { ok: false, reason: 'failed', error: busy };
    if (!c) return { ok: false, reason: 'failed', error: 'Read aloud failed' };
    return (await c.action(api.dictation.speakMessage, { message_id: messageId, chunk })) as SpeakChunkResult;
  },
  get playAudio() {
    return readAloudAvailable() ? (bytes: ArrayBuffer) => playClip(bytes) : undefined;
  },
};

function player(): ReadAloud {
  if (!slot.player) slot.player = createReadAloud(host);
  return slot.player;
}

/** A screen takes the client for as long as it is mounted. Screens stack (a pushed one keeps the first
 *  mounted), so the client stays until the last of them lets go. Returns this screen's release. */
export function bindReadAloudConvex(convex: ConvexAction): () => void {
  slot.convex = convex;
  slot.binds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    slot.binds = Math.max(0, slot.binds - 1);
    if (slot.binds === 0) slot.convex = null;
  };
}

export function readAloudState(): ReadAloudState {
  return slot.player?.state ?? READ_ALOUD_IDLE;
}

export function subscribeReadAloud(fn: () => void): () => void {
  return player().subscribe(fn);
}

/** Whether a huddle is on: connecting or connected, muted or not. */
export function readAloudCallBusy(): boolean {
  const phase = getCallSnapshot().phase;
  return phase === 'connecting' || phase === 'connected';
}

/** Why a voice may not start now (a huddle, a room recording, an open dictation), as the line to show, or null. */
export function readAloudBusy(): string | null {
  if (readAloudCallBusy()) return READ_ALOUD_CALL_BUSY;
  const rec = getRecorderSnapshot().phase;
  if (rec === 'starting' || rec === 'recording' || rec === 'finishing') return READ_ALOUD_RECORDING_BUSY;
  if (dictationRunning()) return READ_ALOUD_DICTATING;
  return null;
}

/** Read this message now. Returns the line to show when it may not start, else null. */
export function startReadAloud(req: ReadAloudRequest & { conversationId: string }): string | null {
  const busy = readAloudBusy();
  if (busy) return busy;
  if (!readAloudAvailable()) return READ_ALOUD_NEEDS_UPDATE;
  slot.conversationId = req.conversationId;
  player().start({ ...req, scope: req.conversationId });
  return null;
}

/** A new reply, after what plays now. Nothing while the microphone is busy or where nothing can play. */
export function enqueueReadAloud(req: ReadAloudRequest & { conversationId: string }): void {
  if (readAloudBusy() || !readAloudAvailable()) return;
  slot.conversationId = req.conversationId;
  player().enqueue({ ...req, scope: req.conversationId });
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/** The person left this conversation: its voice stops. */
export function stopReadAloudFor(conversationId: string): void {
  if (slot.conversationId === conversationId) slot.player?.stop();
}

/** For tests: forget the player. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.convex = null;
  slot.binds = 0;
  slot.conversationId = null;
  _resetReadAloudModulesForTests();
}
