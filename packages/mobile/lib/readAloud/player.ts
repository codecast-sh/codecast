// The phone's one Read aloud player: the shared controller (what plays when,
// one voice at a time) over the server's vendor voice, played with
// the audio player the app already ships (expo-audio). The clip is written to
// a folder of its own in the cache only for as long as it plays
// (expo-file-system), then deleted. The folder is emptied once at app start and
// before the process's first clip (clearReadAloudClips), and a clip's file goes
// whenever making the clip fails halfway. Both modules load through optionalNative:
// where either is missing the action is absent (readAloudAvailable) and a
// started read says so. There is no system voice here: that needs a native
// module an installed binary does not have (expo-speech).
import { AppState } from 'react-native';
import { api } from '@codecast/convex/convex/_generated/api';
import type { SpeakChunkResult } from '@codecast/shared/contracts/readAloud';
import { dictationRunning } from '@codecast/shared/contracts/dictation';
import { createReadAloud, READ_ALOUD_IDLE, type ReadAloud, type ReadAloudHost, type ReadAloudPlayback, type ReadAloudRequest, type ReadAloudState } from '@codecast/shared/contracts/readAloudPlayer';
import { getCallSnapshot } from '../calls/callManager';
import { CLIP_FOLDER, clearReadAloudClips, getAudio, getFileSystem, readAloudAvailable, _resetReadAloudModulesForTests } from './available';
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

function startClip(bytes: ArrayBuffer): ReadAloudPlayback {
  const a = getAudio();
  const fs = getFileSystem();
  if (!a || !fs) throw new Error(READ_ALOUD_NEEDS_UPDATE);
  // Setting the audio mode for playback ends a running recording: look again at the moment of playing.
  const busy = readAloudBusy();
  if (busy) throw new Error(busy);
  // Before the first clip of the process: what an earlier run left is gone (the app also does this at start).
  clearReadAloudClips();
  const dir = new fs.Directory(fs.Paths.cache, CLIP_FOLDER);
  const file = new fs.File(dir, `read-aloud-${Date.now()}-${++clipSeq}.mp3`);
  let player: ReturnType<NonNullable<typeof a>['createAudioPlayer']> | undefined;
  let sub: { remove(): void } | undefined;
  try {
    dir.create({ idempotent: true, intermediates: true });
    file.create({ overwrite: true });
    file.write(new Uint8Array(bytes));
    player = a.createAudioPlayer({ uri: file.uri });
    sub = player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish) end();
    });
  } catch (e) {
    // Whatever was made so far goes: no file stays for a clip that never played.
    try {
      sub?.remove();
    } catch {}
    try {
      player?.remove();
    } catch {}
    try {
      file.delete();
    } catch {}
    // The platform's own words never reach the person.
    throw new Error('Read aloud stopped');
  }
  const clipPlayer = player;
  const clipSub = sub;
  let finish!: (err?: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = (err) => (err ? reject(err) : resolve());
  });
  let over = false;
  const limit = setTimeout(() => end(), CLIP_LIMIT_MS);
  function end(err?: Error) {
    if (over) return;
    over = true;
    clearTimeout(limit);
    try {
      clipSub.remove();
    } catch {}
    try {
      clipPlayer.pause();
      clipPlayer.remove();
    } catch {}
    try {
      file.delete();
    } catch {}
    finish(err);
  }
  void (async () => {
    try {
      await a.setAudioModeAsync({ playsInSilentMode: true });
      if (!over) clipPlayer.play();
    } catch (e) {
      end(e instanceof Error ? e : new Error('Read aloud stopped'));
    }
  })();
  return { done, stop: () => end() };
}

/** A holder, not module state the shared guards track: one app, one player. */
const slot: { player: ReadAloud | null; convex: ConvexAction | null; conversationId: string | null; binds: number; played: boolean; watching: boolean; auto: boolean } = { player: null, convex: null, conversationId: null, binds: 0, played: false, watching: false, auto: false };

/**
 * A clip, once the app is in front: no clip ever starts while it is not, because nothing in front could stop it. In the
 * control centre, a call banner or the app switcher (`inactive`), and for a later part of a read also in the background,
 * the clip waits and starts when the app is active again. A read that has not sounded yet ends in the background (see
 * watchAppState). A clip that already plays is the OS's: expo-audio pauses its players as the app goes to the background
 * (the phone locked too) and resumes them on return, unless the mode says otherwise, and this one does not. The reply may be
 * replaced while a clip waits, so `replaced` is asked again as the app comes back, and a clip of other words never starts.
 */
function playClip(bytes: ArrayBuffer, replaced: () => boolean): ReadAloudPlayback {
  const app = AppState.currentState;
  if (app !== 'inactive' && app !== 'background') {
    const clip = startClip(bytes);
    slot.played = true;
    return clip;
  }
  if (app === 'background' && !slot.played) {
    stopReadAloud();
    return { done: Promise.resolve(), stop: () => {} };
  }
  let inner: ReadAloudPlayback | null = null;
  let stopped = false;
  let dropped = false;
  let finish!: (err?: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    finish = (err) => (err ? reject(err) : resolve());
  });
  const sub = AppState.addEventListener('change', (next) => {
    if (next !== 'active' || inner || stopped) return;
    sub.remove();
    if (replaced()) {
      dropped = true;
      return finish();
    }
    try {
      inner = startClip(bytes);
      slot.played = true;
      inner.done.then(() => finish(), finish);
    } catch (e) {
      finish(e instanceof Error ? e : new Error('Read aloud stopped'));
    }
  });
  return {
    done,
    dropped: () => dropped,
    stop: () => {
      stopped = true;
      sub.remove();
      inner?.stop();
      finish();
    },
  };
}

/** Leaving the app while a read still waits for its first sound ends it: nothing in front could stop it. */
function watchAppState(): void {
  if (slot.watching) return;
  slot.watching = true;
  AppState.addEventListener('change', (next) => {
    if (next === 'background' && !slot.played && readAloudState().phase !== 'idle') stopReadAloud();
  });
}

const host: ReadAloudHost = {
  fetchChunk: async (messageId, chunk): Promise<SpeakChunkResult> => {
    const c = slot.convex;
    const busy = readAloudBusy();
    if (busy) return { ok: false, reason: 'failed', error: busy };
    if (!c) return { ok: false, reason: 'failed', error: 'Read aloud failed' };
    return (await c.action(api.dictation.speakMessage, { message_id: messageId, chunk })) as SpeakChunkResult;
  },
  get playAudio() {
    return readAloudAvailable() ? (bytes: ArrayBuffer, _mime: string, replaced: () => boolean) => playClip(bytes, replaced) : undefined;
  },
};

function player(): ReadAloud {
  if (!slot.player) slot.player = createReadAloud(host);
  watchAppState();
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
function readAloudCallBusy(): boolean {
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
  slot.played = false;
  slot.auto = false;
  player().start({ ...req, scope: req.conversationId });
  return null;
}

/**
 * A new reply, read by itself. Never cuts a read that plays, never starts with
 * the app out of front (nothing could stop it), never under a call or a
 * recording. False when it did not start; nothing is shown either way.
 */
export function startAutoReadAloud(req: ReadAloudRequest & { conversationId: string }): boolean {
  if (readAloudBusy() || !readAloudAvailable() || AppState.currentState !== 'active') return false;
  if (!player().startAuto({ ...req, scope: req.conversationId })) return false;
  slot.conversationId = req.conversationId;
  slot.played = false;
  slot.auto = true;
  return true;
}

/** Whether the read now playing is a new reply read by itself (turning that off ends it). */
export function readAloudIsAuto(): boolean {
  return slot.auto && readAloudState().phase !== 'idle';
}

export function stopReadAloud(): void {
  slot.player?.stop();
}

/** The person left this conversation: its voice stops. */
export function stopReadAloudFor(conversationId: string): void {
  if (slot.conversationId === conversationId) slot.player?.stop();
}

/** A fork's temporary id became the real one: the screen under the old id goes and the one under the new id
 *  takes its place, so the voice that was reading for the old id now belongs to the new. */
export function handReadAloudOver(from: string, to: string): void {
  if (slot.conversationId === from) slot.conversationId = to;
}

/** For tests: forget the player. */
export function _resetReadAloudForTests(): void {
  slot.player?.stop();
  slot.player = null;
  slot.convex = null;
  slot.binds = 0;
  slot.conversationId = null;
  slot.played = false;
  slot.auto = false;
  _resetReadAloudModulesForTests();
}
