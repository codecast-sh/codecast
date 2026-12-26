// A new reply read by itself (startAuto): it never cuts what plays, it is silent
// about every failure, and a spent day's allowance ends these reads for the day.
import { describe, expect, test } from "bun:test";
import type { SpeakChunkResult } from "./readAloud";
import { createReadAloud, type ReadAloudHost, type ReadAloudPlayback } from "./readAloudPlayer";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const audio: SpeakChunkResult = { ok: true, chunk: 0, chunks: 1, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([1]).buffer };
const refused = (reason: "limited" | "unconfigured" | "failed"): SpeakChunkResult => ({ ok: false, reason, error: "x" });

function rig(opts: { vendor?: () => Promise<SpeakChunkResult>; system?: boolean; play?: () => ReadAloudPlayback } = {}) {
  const log: string[] = [];
  const ends: Array<() => void> = [];
  let t = 0;
  const host: ReadAloudHost = {
    fetchChunk: (m) => {
      log.push(`fetch ${m}`);
      return (opts.vendor ?? (() => Promise.resolve(audio)))();
    },
    playAudio:
      opts.play ??
      (() => {
        log.push("play");
        let end!: () => void;
        const done = new Promise<void>((res) => (end = res));
        ends.push(end);
        return { done, stop: end };
      }),
    speakSystem: opts.system === false ? undefined : (text) => (log.push(`say ${text}`), { done: Promise.resolve(), stop() {} }),
    now: () => t,
  };
  const player = createReadAloud(host);
  return { player, log, ends, advance: (ms: number) => (t += ms) };
}

describe("startAuto", () => {
  test("reads a reply when nothing plays, and says it started", async () => {
    const r = rig();
    expect(r.player.startAuto({ messageId: "m1", text: "Hello." })).toBe(true);
    await flush();
    expect(r.log).toEqual(["fetch m1", "play"]);
    r.ends[0]!();
    await flush();
    expect(r.player.state.phase).toBe("idle");
  });

  test("never cuts what plays: it does not start, and the read goes on", async () => {
    const r = rig();
    r.player.start({ messageId: "pressed", text: "One." });
    await flush();
    expect(r.player.startAuto({ messageId: "m2", text: "Two." })).toBe(false);
    await flush();
    expect(r.log).toEqual(["fetch pressed", "play"]);
    expect(r.player.state).toMatchObject({ messageId: "pressed", phase: "playing" });
  });

  test("not while a read is still loading", async () => {
    const r = rig({ vendor: () => new Promise(() => {}) });
    r.player.start({ messageId: "pressed", text: "One." });
    expect(r.player.startAuto({ messageId: "m2", text: "Two." })).toBe(false);
  });

  test("a clip the browser refuses to play ends in silence: no error to show, and nothing tries again", async () => {
    let tries = 0;
    const r = rig({
      play: () => {
        tries++;
        return { done: Promise.reject(new Error("Read aloud stopped")), stop() {} };
      },
    });
    r.player.startAuto({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
    await flush();
    expect(tries).toBe(1);
  });

  test("the same failure for a pressed read is still shown", async () => {
    const r = rig({ play: () => ({ done: Promise.reject(new Error("Read aloud stopped")), stop() {} }) });
    r.player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.player.state.error).toBe("Read aloud stopped");
  });

  test("a vendor failure is silent for a new reply", async () => {
    const r = rig({ vendor: () => Promise.resolve(refused("failed")), system: false });
    r.player.startAuto({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("with no key the device's voice reads it", async () => {
    const r = rig({ vendor: () => Promise.resolve(refused("unconfigured")) });
    r.player.startAuto({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.log).toEqual(["fetch m1", "say Hello."]);
  });

  test("the day's allowance spent ends it quietly: no device voice, no line, and no further request that day", async () => {
    const r = rig({ vendor: () => Promise.resolve(refused("limited")) });
    expect(r.player.startAuto({ messageId: "m1", text: "Hello." })).toBe(true);
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
    expect(r.log).toEqual(["fetch m1"]);
    r.advance(23 * 60 * 60_000);
    expect(r.player.startAuto({ messageId: "m2", text: "Again." })).toBe(false);
    expect(r.log).toEqual(["fetch m1"]);
    // A press still asks, and is told.
    r.player.start({ messageId: "m3", text: "Pressed." });
    await flush();
    expect(r.log).toContain("fetch m3");
    expect(r.player.state.error).toBe("Read aloud limit reached for today");
  });

  test("the next day it asks again", async () => {
    const r = rig({ vendor: () => Promise.resolve(refused("limited")) });
    r.player.startAuto({ messageId: "m1", text: "Hello." });
    await flush();
    r.advance(25 * 60 * 60_000);
    expect(r.player.startAuto({ messageId: "m2", text: "Again." })).toBe(true);
  });

  test("a pressed read that meets the limit is not remembered as a reason to skip new replies", async () => {
    const r = rig({ vendor: () => Promise.resolve(refused("limited")) });
    r.player.start({ messageId: "m1", text: "Hello." });
    await flush();
    expect(r.player.startAuto({ messageId: "m2", text: "Again." })).toBe(true);
  });
});
