// What the browser gives Read aloud: the server's vendor voice, played through
// an audio element, and the browser's own voice (speechSynthesis). What plays
// when, and what stops it, is the shared controller's
// (@codecast/shared/contracts/readAloudPlayer).
import { api } from "@codecast/convex/convex/_generated/api";
import type { SpeakChunkResult } from "@codecast/shared/contracts/readAloud";
import { READ_ALOUD_NO_VOICE, type ReadAloudHost, type ReadAloudPlayback } from "@codecast/shared/contracts/readAloudPlayer";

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
  el.play().catch(() => {
    release();
    settle.reject(new Error("Read aloud stopped"));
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

/** How long a browser that has not listed its voices yet is waited for. */
export const VOICE_WAIT_MS = 1500;

/** The languages the person reads in, most specific first: the page's, then the browser's. */
export function preferredLanguages(): string[] {
  const langs = [typeof document !== "undefined" ? document.documentElement.lang : "", ...(typeof navigator !== "undefined" ? (navigator.languages?.length ? navigator.languages : [navigator.language]) : [])];
  return langs.filter(Boolean).map((l) => l.replace(/_/g, "-").toLowerCase());
}

/**
 * The voice to speak with, or null. Only a voice that runs on this device
 * (`localService === true`) is ever chosen: a remote one sends the words to
 * whoever runs it, and the browser would use it silently when the default is
 * remote. The page's language first, then the browser's, then the default
 * voice when it is local, then any local one.
 */
export function pickLocalVoice(voices: readonly SpeechSynthesisVoice[], langs: readonly string[] = preferredLanguages()): SpeechSynthesisVoice | null {
  const local = voices.filter((v) => v.localService === true);
  const lang = (v: SpeechSynthesisVoice) => (v.lang || "").replace(/_/g, "-").toLowerCase();
  for (const want of langs) {
    const primary = want.split("-")[0]!;
    const exact = local.filter((v) => lang(v) === want);
    const same = exact.length ? exact : local.filter((v) => lang(v).split("-")[0] === primary);
    if (same.length) return same.find((v) => v.default) ?? same[0]!;
  }
  return local.find((v) => v.default) ?? local[0] ?? null;
}

/**
 * One utterance of a voice that runs on this device. The voice is chosen by
 * `pickLocalVoice` and set on the utterance (an unset voice would be the
 * browser's default, which may be a remote one); with none, the line is "No
 * voice available here". A browser that has not listed its voices yet is
 * waited for up to `voiceWaitMs`, and Stop during that wait stops the read.
 * `cancel` ends an utterance with an error event some browsers raise as
 * "canceled" or "interrupted": that is a stop.
 */
export function sayText(text: string, limitMs: number = PLAYBACK_LIMIT_MS, voiceWaitMs: number = VOICE_WAIT_MS): ReadAloudPlayback {
  const synth = window.speechSynthesis;
  let stopped = false;
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let waiting: { timer: ReturnType<typeof setTimeout>; off: () => void } | null = null;
  const speak = () => {
    waiting = null;
    if (stopped) return;
    const voice = pickLocalVoice(synth.getVoices());
    if (!voice) {
      settle.reject(new Error(READ_ALOUD_NO_VOICE));
      return;
    }
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.voice = voice;
    utterance.lang = voice.lang;
    // A voice that never says it is done (a browser that lost its voices) is let go.
    watchdog = setTimeout(() => {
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
      else settle.reject(new Error("Read aloud stopped"));
    };
    synth.speak(utterance);
  };
  if (synth.getVoices().length) speak();
  else {
    // Some browsers list their voices only after a first call, and say so with an event.
    const go = () => {
      const w = waiting;
      if (!w) return;
      clearTimeout(w.timer);
      w.off();
      speak();
    };
    synth.addEventListener("voiceschanged", go);
    waiting = { timer: setTimeout(go, voiceWaitMs), off: () => synth.removeEventListener("voiceschanged", go) };
  }
  return {
    done,
    stop: () => {
      stopped = true;
      clearTimeout(watchdog);
      if (waiting) {
        clearTimeout(waiting.timer);
        waiting.off();
        waiting = null;
      } else synth.cancel();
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
