// The phone's microphone for dictation: the `open` half of the shared
// controller's host (shared/contracts/dictation). It asks for the microphone,
// then opens the live recognizer on it (lib/asrCapture, roomKey null, so the
// pipe mints a dictation key rather than a call's). Every refusal rejects with
// the one line the mic shows.

import type { ConvexReactClient } from 'convex/react';
import { DICTATION_CALL_BUSY, DICTATION_RECORDING_BUSY, type DictationHost } from '@codecast/shared/contracts/dictation';
import { micTapSupported, startAsrCapture } from './asrCapture';
import { getCallSnapshot } from './calls/callManager';
import { getRecorderSnapshot } from './recorder';
import { optionalNative } from './optionalNative';
import { stopReadAloud } from './readAloud/player';

export const DICTATION_NEEDS_UPDATE = 'Dictation needs a newer app version';
export const DICTATION_NEEDS_MIC = 'Codecast needs the microphone to dictate. Turn it on in Settings.';
/** What a start nobody wants any more rejects with (the controller ignores it). */
export const DICTATION_ABANDONED = 'Dictation was cancelled';

// expo-audio only for the permission prompt and the audio session, loaded the
// way lib/recorder.ts does. Without it the recognizer's own getUserMedia asks.
let audio: typeof import('expo-audio') | null = null;
function getAudio() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (!audio) audio = optionalNative('ExpoAudio', () => require('expo-audio'));
  return audio;
}

/** A huddle or the room recorder holds the microphone (the web's words). */
export { DICTATION_CALL_BUSY, DICTATION_RECORDING_BUSY };
/** The OS refused a microphone the person already granted (an interruption). */
export const DICTATION_MIC_UNAVAILABLE = 'Mic unavailable. Try again.';

/** Something else holds the microphone: a huddle, or the room recorder. */
function micBusy(): string | null {
  const call = getCallSnapshot().phase;
  if (call === 'connecting' || call === 'connected') return DICTATION_CALL_BUSY;
  const rec = getRecorderSnapshot().phase;
  if (rec === 'starting' || rec === 'recording' || rec === 'finishing') return DICTATION_RECORDING_BUSY;
  return null;
}

/** The audio session back to playback, so a reply's sound is not routed to
 *  the earpiece after a dictation (the recorder does the same on stop). */
function releaseAudioSession() {
  if (micBusy()) return;
  void getAudio()
    ?.setAudioModeAsync({ allowsRecording: false })
    .catch(() => {});
}

export function phoneDictationHost(convex: ConvexReactClient, languages: string[]): DictationHost {
  return {
    async open(events, signal) {
      // The microphone is about to open: a reply being read aloud stops, so its voice is never heard as the person's.
      stopReadAloud();
      if (!micTapSupported()) throw new Error(DICTATION_NEEDS_UPDATE);
      const busy = micBusy();
      if (busy) throw new Error(busy);
      // Cancelled, or a huddle took the microphone, during a slow step: stop
      // there, before the audio session flips, a tap opens or a key is minted.
      const abandon = () => {
        if (signal.aborted) throw new Error(DICTATION_ABANDONED);
      };
      const a = getAudio();
      if (a) {
        let granted = false;
        try {
          granted =
            (await a.getRecordingPermissionsAsync()).granted ||
            (await a.requestRecordingPermissionsAsync()).granted;
        } catch {}
        abandon();
        if (!granted) throw new Error(DICTATION_NEEDS_MIC);
        try {
          await a.setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
        } catch {}
        if (signal.aborted) {
          releaseAudioSession();
          abandon();
        }
      }
      const startedAt = Date.now();
      const capture = await startAsrCapture({
        convex,
        roomKey: null,
        clock: () => Math.max(0, Date.now() - startedAt),
        languages,
        signal,
        startMic: true,
        events: {
          onPartial: events.onPartial,
          onUtterance: events.onUtterance,
          onFailed: events.onFailed,
          onDropped: events.onDropped,
        },
      });
      if (signal.aborted) {
        capture?.close();
        releaseAudioSession();
        abandon();
      }
      if (!capture) {
        releaseAudioSession();
        // The binary can tap PCM (checked above), so the OS refused the
        // microphone this time: a denied prompt, or a pending interruption.
        throw new Error(a ? DICTATION_MIC_UNAVAILABLE : DICTATION_NEEDS_MIC);
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        releaseAudioSession();
      };
      return {
        async finish() {
          try {
            await capture.finish();
          } finally {
            release();
          }
        },
        close() {
          capture.close();
          release();
        },
      };
    },
  };
}
