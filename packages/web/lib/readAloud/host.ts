// What the browser gives Read aloud: the server's vendor voice, played through
// an audio element, and the browser's own voice (speechSynthesis). What plays
// when, and what stops it, is the shared controller's
// (@codecast/shared/contracts/readAloudPlayer).
import { api } from "@codecast/convex/convex/_generated/api";
import type { SpeakChunkResult } from "@codecast/shared/contracts/readAloud";
import { ReadAloudBlocked, type ReadAloudHost, type ReadAloudPlayback } from "@codecast/shared/contracts/readAloudPlayer";

export type ConvexAction = { action: (fn: any, args: any) => Promise<any> };

/** A clip or an utterance that never reports its end is let go after this long (a chunk is about a minute of speech). */
export const PLAYBACK_LIMIT_MS = 5 * 60_000;

/** A clip through an audio element. Stop pauses it and lets `done` resolve; so does `limitMs` with no end in sight. */
export function playClip(audio: ArrayBuffer, mime: string, limitMs: number = PLAYBACK_LIMIT_MS): ReadAloudPlayback {
  const url = URL.createObjectURL(new Blob([audio], { type: mime }));
  const el = new Audio(url);
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  const release = () => {
    clearTimeout(watchdog);
    URL.revokeObjectURL(url);
  };
  const watchdog = setTimeout(() => {
    try {
      el.pause();
    } catch {}
    release();
    settle.resolve();
  }, limitMs);
  el.onended = () => {
    release();
    settle.resolve();
  };
  el.onerror = () => {
    release();
    settle.reject(new Error("Read aloud stopped"));
  };
  el.play().catch((e: unknown) => {
    release();
    // The browser's autoplay rule: say what to do, not the browser's own words.
    settle.reject(e instanceof Error && e.name === "NotAllowedError" ? new ReadAloudBlocked() : new Error("Read aloud stopped"));
  });
  return {
    done,
    stop: () => {
      el.pause();
      release();
      settle.resolve();
    },
  };
}

/** One utterance of the browser's voice. `cancel` ends it with an error event
 *  some browsers raise as "canceled" or "interrupted": that is a stop. */
export function sayText(text: string, limitMs: number = PLAYBACK_LIMIT_MS): ReadAloudPlayback {
  const synth = window.speechSynthesis;
  const utterance = new SpeechSynthesisUtterance(text);
  let stopped = false;
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  // A voice that never says it is done (a browser that lost its voices) is let go.
  const watchdog = setTimeout(() => {
    stopped = true;
    synth.cancel();
    settle.resolve();
  }, limitMs);
  utterance.onend = () => {
    clearTimeout(watchdog);
    settle.resolve();
  };
  utterance.onerror = (e) => {
    clearTimeout(watchdog);
    if (stopped || e.error === "canceled" || e.error === "interrupted") settle.resolve();
    else settle.reject(e.error === "not-allowed" ? new ReadAloudBlocked() : new Error("Read aloud stopped"));
  };
  synth.speak(utterance);
  return {
    done,
    stop: () => {
      stopped = true;
      clearTimeout(watchdog);
      synth.cancel();
      settle.resolve();
    },
  };
}

export const hasSystemVoice = () => typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";

/** The host for this window. `convex` is read at each press, so it may arrive late. */
export function webReadAloudHost(convex: () => ConvexAction | null, busy?: ReadAloudHost["busy"]): ReadAloudHost {
  return {
    busy,
    fetchChunk: async (messageId, chunk): Promise<SpeakChunkResult> => {
      const c = convex();
      if (!c) return { ok: false, reason: "failed", error: "Read aloud failed" };
      return (await c.action(api.dictation.speakMessage, { message_id: messageId, chunk })) as SpeakChunkResult;
    },
    playAudio: typeof Audio === "undefined" ? undefined : playClip,
    speakSystem: hasSystemVoice() ? sayText : undefined,
  };
}
