// What the browser gives Read aloud: the server's vendor voice, played through
// an audio element, and the browser's own voice (speechSynthesis). What plays
// when, and what stops it, is the shared controller's
// (@codecast/shared/contracts/readAloudPlayer).
import { api } from "@codecast/convex/convex/_generated/api";
import type { SpeakChunkResult } from "@codecast/shared/contracts/readAloud";
import type { ReadAloudHost, ReadAloudPlayback } from "@codecast/shared/contracts/readAloudPlayer";

export type ConvexAction = { action: (fn: any, args: any) => Promise<any> };

/** A clip through an audio element. Stop pauses it and lets `done` resolve. */
function playClip(audio: ArrayBuffer, mime: string): ReadAloudPlayback {
  const url = URL.createObjectURL(new Blob([audio], { type: mime }));
  const el = new Audio(url);
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  const release = () => URL.revokeObjectURL(url);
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
    // A press that was refused by the browser's autoplay rule is a failure to show, not silence.
    settle.reject(e instanceof Error ? e : new Error("Read aloud stopped"));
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
function sayText(text: string): ReadAloudPlayback {
  const synth = window.speechSynthesis;
  const utterance = new SpeechSynthesisUtterance(text);
  let stopped = false;
  let settle!: { resolve: () => void; reject: (e: Error) => void };
  const done = new Promise<void>((resolve, reject) => (settle = { resolve, reject }));
  utterance.onend = () => settle.resolve();
  utterance.onerror = (e) => (stopped || e.error === "canceled" || e.error === "interrupted" ? settle.resolve() : settle.reject(new Error("Read aloud stopped")));
  synth.speak(utterance);
  return {
    done,
    stop: () => {
      stopped = true;
      synth.cancel();
      settle.resolve();
    },
  };
}

export const hasSystemVoice = () => typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined";

/** The host for this window. `convex` is read at each press, so it may arrive late. */
export function webReadAloudHost(convex: () => ConvexAction | null): ReadAloudHost {
  return {
    fetchChunk: async (messageId, chunk): Promise<SpeakChunkResult> => {
      const c = convex();
      if (!c) return { ok: false, reason: "failed", error: "Read aloud failed" };
      return (await c.action(api.dictation.speakMessage, { message_id: messageId, chunk })) as SpeakChunkResult;
    },
    playAudio: typeof Audio === "undefined" ? undefined : playClip,
    speakSystem: hasSystemVoice() ? sayText : undefined,
  };
}
