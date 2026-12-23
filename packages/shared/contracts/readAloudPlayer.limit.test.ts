import { describe, expect, test } from "bun:test";
import type { SpeakChunkResult } from "./readAloud";
import { createReadAloud, READ_ALOUD_LOAD_LIMIT_MS, READ_ALOUD_TOO_SLOW, type ReadAloudHost, type ReadAloudPlayback } from "./readAloudPlayer";

// A service that never answers ends with a line, for the first part and every later one, on a clock the test holds.

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};
const part = (chunk: number, chunks: number): SpeakChunkResult => ({ ok: true, chunk, chunks, truncated: false, mime: "audio/mpeg", audio: new Uint8Array([chunk]).buffer });

function rig(opts: { chunks?: number; hold: number[]; system?: boolean }) {
  const log: string[] = [];
  const ends: Array<() => void> = [];
  const releases = new Map<number, () => void>();
  let clock = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  let nextTimer = 0;
  const play = (name: string): ReadAloudPlayback => {
    let end!: () => void;
    const done = new Promise<void>((res) => (end = res));
    ends.push(end);
    log.push(`play ${name}`);
    return { done, stop: end };
  };
  const host: ReadAloudHost = {
    fetchChunk: (_m, n) => {
      log.push(`fetch ${n}`);
      if (!opts.hold.includes(n)) return Promise.resolve(part(n, opts.chunks ?? 1));
      return new Promise((res) => releases.set(n, () => res(part(n, opts.chunks ?? 1))));
    },
    playAudio: (a) => play(`audio${new Uint8Array(a)[0]}`),
    speakSystem: opts.system ? (text) => play(`say ${text}`) : undefined,
    after: (fn, ms) => {
      const id = nextTimer++;
      timers.set(id, { at: clock + ms, fn });
      return () => void timers.delete(id);
    },
  };
  const player = createReadAloud(host);
  const advance = async (ms: number) => {
    clock += ms;
    for (const [id, t] of [...timers]) if (t.at <= clock) (timers.delete(id), t.fn());
    await flush();
  };
  return { player, log, ends, releases, advance, timers };
}

describe("the limit on loading", () => {
  test("a first part that never comes ends the read with a line, and a late answer is dropped", async () => {
    const r = rig({ hold: [0] });
    r.player.start({ messageId: "m", text: "Hello." });
    await flush();
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS - 1);
    expect(r.player.state.phase).toBe("loading");
    await r.advance(1);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_TOO_SLOW });
    r.releases.get(0)!();
    await flush();
    expect(r.log).toEqual(["fetch 0"]);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_TOO_SLOW });
  });

  test("a first part that comes in time is played and its timer is gone", async () => {
    const r = rig({ hold: [0] });
    r.player.start({ messageId: "m", text: "Hello." });
    await flush();
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS - 1);
    r.releases.get(0)!();
    await flush();
    expect(r.player.state.phase).toBe("playing");
    expect(r.timers.size).toBe(0);
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS * 2);
    expect(r.player.state.phase).toBe("playing");
  });

  test("a later part is waited for from when its clip ended, not from when it was asked for", async () => {
    const r = rig({ chunks: 2, hold: [1] });
    r.player.start({ messageId: "m", text: "Hello." });
    await flush();
    // The next part is asked for while the first plays, and the first plays for longer than the limit.
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS * 3);
    expect(r.player.state.phase).toBe("playing");
    r.ends[0]!();
    await flush();
    expect(r.player.state.phase).toBe("loading");
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS - 1);
    expect(r.player.state.phase).toBe("loading");
    await r.advance(1);
    expect(r.player.state).toMatchObject({ phase: "idle", error: READ_ALOUD_TOO_SLOW });
    r.releases.get(1)!();
    await flush();
    expect(r.log).toEqual(["fetch 0", "fetch 1", "play audio0"]);
  });

  test("where the device has a voice it takes over when the first part is too slow, and says nothing of it", async () => {
    const r = rig({ hold: [0], system: true });
    r.player.start({ messageId: "m", text: "Hello." });
    await flush();
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS);
    expect(r.log).toEqual(["fetch 0", "play say Hello."]);
    r.ends[0]!();
    await flush();
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });

  test("a stop before the limit leaves nothing to fire an error later", async () => {
    const r = rig({ hold: [0] });
    r.player.start({ messageId: "m", text: "Hello." });
    await flush();
    r.player.stop();
    await r.advance(READ_ALOUD_LOAD_LIMIT_MS * 2);
    expect(r.player.state).toMatchObject({ phase: "idle", error: null });
  });
});
