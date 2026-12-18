// A call's sound, counted from what the decoder reports.
//
// The summary is only worth sending if it counts what somebody heard: speech
// the decoder made up over missing packets. Two things look the same in the
// raw totals and are not that, and each gets a test: the quiet after a voice
// stops, and a voice that muted.
import { describe, expect, test } from "bun:test";
import { micKindOf, newCallQuality, noteMic, noteVoices, summarizeCall, type VoiceStats } from "./callQuality";

/** Running totals after `seconds` of a voice, `gapMs` of it made up. */
const totals = (seconds: number, gapMs = 0, more: Partial<VoiceStats> = {}): VoiceStats => ({
  totalSamplesDuration: seconds,
  concealedSamples: (gapMs / 1000) * 48_000,
  silentConcealedSamples: 0,
  packetsReceived: seconds * 50,
  packetsLost: 0,
  jitter: 0.004,
  ...more,
});

const voice = (stats: VoiceStats | null, speaking = true, identity = "ashot") => [{ identity, speaking, stats }];

describe("call quality", () => {
  test("a clean call is all heard and nothing made up", () => {
    const q = newCallQuality(0);
    for (let s = 0; s <= 60; s += 3) noteVoices(q, voice(totals(s)));
    expect(summarizeCall(q, 60_000)).toMatchObject({
      seconds: 60,
      heard_s: 60,
      concealed_ms: 0,
      rough_beats: 0,
      voice_beats: 20,
      lost_pct: 0,
      jitter_ms: 4,
    });
  });

  test("a stretch that lost a word is a rough beat, and a click is not", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(0)));
    noteVoices(q, voice(totals(3, 20)));
    noteVoices(q, voice(totals(6, 320)));
    noteVoices(q, voice(totals(9, 320)));
    const s = summarizeCall(q, 40_000)!;
    expect(s.concealed_ms).toBe(320);
    expect(s.rough_beats).toBe(1);
    expect(s.voice_beats).toBe(3);
  });

  test("the quiet the decoder fills after a voice stops is not a gap", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(0)));
    noteVoices(q, voice({ ...totals(3), concealedSamples: 96_000, silentConcealedSamples: 96_000 }));
    expect(summarizeCall(q, 40_000)!.concealed_ms).toBe(0);
  });

  test("a muted voice's beats are not counted, and its return starts clean", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(0)));
    noteVoices(q, voice(totals(3)));
    // Muted: the sender stops and the decoder conceals the whole beat.
    noteVoices(q, voice(totals(6, 3000), false));
    // The beat the unmute lands in still carries the end of that quiet.
    noteVoices(q, voice(totals(9, 3150)));
    noteVoices(q, voice(totals(12, 3150)));
    const s = summarizeCall(q, 40_000)!;
    expect(s.concealed_ms).toBe(0);
    expect(s.voice_beats).toBe(2);
  });

  test("a resubscribed voice's totals start over without counting backwards", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(0)));
    noteVoices(q, voice(totals(30, 100)));
    noteVoices(q, voice(totals(1)));
    noteVoices(q, voice(totals(4)));
    expect(summarizeCall(q, 40_000)).toMatchObject({ heard_s: 33, concealed_ms: 100 });
  });

  test("loss is a share of every packet that should have come", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(0)));
    noteVoices(q, voice(totals(3, 0, { packetsReceived: 185, packetsLost: 15 })));
    expect(summarizeCall(q, 40_000)!.lost_pct).toBe(7.5);
  });

  test("someone who left takes their totals with them", () => {
    const q = newCallQuality(0);
    noteVoices(q, voice(totals(30)));
    noteVoices(q, []);
    expect(q.last.size).toBe(0);
  });

  test("a call too short to say anything sends nothing", () => {
    const q = newCallQuality(0);
    expect(summarizeCall(q, 20_000)).toBeNull();
  });
});

describe("what this side talked through", () => {
  test("only the kind of microphone is kept, never its name", () => {
    expect(micKindOf("Default - Sam’s AirPods Pro (Bluetooth)")).toBe("bluetooth");
    expect(micKindOf("MacBook Pro Microphone (Built-in)")).toBe("builtin");
    expect(micKindOf("Logitech BRIO (046d:085e)")).toBe("other");
    expect(micKindOf(undefined)).toBe("none");
  });

  test("a mute does not erase the microphone the call had", () => {
    const q = newCallQuality(0);
    noteMic(q, "bluetooth", "krisp", 1);
    noteMic(q, "none", "browser");
    expect(q).toMatchObject({ mic: "bluetooth", filter: "browser", filterStalls: 1 });
    noteMic(q, "builtin", "fell_behind", 2);
    expect(summarizeCall(q, 60_000)).toMatchObject({ mic: "builtin", filter: "fell_behind", filter_stalls: 2 });
  });
});
