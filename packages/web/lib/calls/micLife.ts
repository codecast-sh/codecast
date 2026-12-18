// Is this microphone picking anything up?
//
// A laptop closed on a desk still lists its built-in microphone, and that
// microphone hears nothing: the hardware cuts it with the lid. A call that
// would rather open the built-in microphone than a headset's own (joinPrefs)
// must never prefer a dead one, so the preference is trusted only for a
// microphone that was listened to and heard. Listening opens it raw, with the
// browser's processing off, for a fraction of a second: a live capture always
// carries its own noise floor, and a cut one is exact silence.
//
// The verdict belongs to the machine, not the person (the lid is a fact about
// this laptop), so it lives in localStorage under the device's name. It is
// taken again every time the app opens a microphone, because a lid closes.
//
// No store, no room: joinPrefs reads the verdict, and the three places that
// open a microphone ask for a fresh one.

export type MicLife = "live" | "silent";

type Mic = Pick<MediaDeviceInfo, "deviceId" | "label">;

const STORE_KEY = "codecast.micLife";
/** How much raw audio is heard before a microphone is called silent. A live
 *  one is known on its first frames and the listen ends there (a MacBook Pro's,
 *  measured raw in a working room: over the mark 150 ms after the open, and no
 *  400 ms stretch peaking under 2e-3). The stretch is longer than that needs,
 *  because a capture's first frames can ramp up from nothing. */
const LISTEN_MS = 800;
/** The longest a listen waits on a device that hands over nothing at all. */
const GIVE_UP_MS = 1_500;
/** One verdict covers the opens that land together: a join opens the room's
 *  microphone, and a second later the watch asks again. */
const FRESH_MS = 4_000;
/** Peak sample of a live capture's quietest room, with a wide margin under it
 *  (-80 dBFS). A cut microphone reads exactly zero. */
const LIVE_PEAK = 1e-4;

let verdicts: Record<string, MicLife> | null = null;
const judgedAt = new Map<string, number>();
const listening = new Map<string, Promise<MicLife | undefined>>();

function load(): Record<string, MicLife> {
  if (verdicts) return verdicts;
  verdicts = {};
  try {
    const raw = typeof localStorage !== "undefined" ? localStorage.getItem(STORE_KEY) : null;
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === "object") {
      for (const [label, v] of Object.entries(parsed)) if (v === "live" || v === "silent") verdicts[label] = v;
    }
  } catch {}
  return verdicts;
}

function save(): void {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(STORE_KEY, JSON.stringify(verdicts ?? {}));
  } catch {}
}

/** The last verdict on the microphone with this name, on this machine.
 *  Undefined until it has been listened to once. */
export function micLife(label: string | undefined): MicLife | undefined {
  return label ? load()[label] : undefined;
}

/**
 * Listen to a microphone and keep the verdict. Resolves with it, or undefined
 * where this browser cannot listen. `onChange` runs when the verdict is not
 * the one held before, which is when a choice built on it has to be made
 * again. Opens that land together share one listen.
 */
export function listenToMic(mic: Mic, onChange?: () => void): Promise<MicLife | undefined> {
  if (!mic.label || !mic.deviceId) return Promise.resolve(undefined);
  const at = judgedAt.get(mic.label);
  if (at != null && clock() - at < FRESH_MS) return Promise.resolve(micLife(mic.label));
  const running = listening.get(mic.label);
  if (running) return running;
  const next = hear(mic.deviceId)
    .catch(() => undefined)
    .then((heard) => {
      listening.delete(mic.label);
      if (!heard) return micLife(mic.label);
      judgedAt.set(mic.label, clock());
      const all = load();
      if (all[mic.label] === heard) return heard;
      all[mic.label] = heard;
      save();
      onChange?.();
      return heard;
    });
  listening.set(mic.label, next);
  return next;
}

/** The peak a verdict turns on, for the listen and for its test. */
export function lifeOfPeak(peak: number): MicLife {
  return peak > LIVE_PEAK ? "live" : "silent";
}

type Hear = (deviceId: string) => Promise<MicLife | undefined>;

let hear: Hear = hearDevice;
let clock: () => number = Date.now;

/** Open the device raw and judge what comes out. A device that will not open,
 *  or opens and hands over nothing, is not one to prefer: silent. Undefined
 *  only where there is no way to listen at all. */
async function hearDevice(deviceId: string): Promise<MicLife | undefined> {
  const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
  const Processor = (globalThis as any).MediaStreamTrackProcessor;
  if (!md?.getUserMedia || typeof Processor !== "function") return undefined;
  let stream: MediaStream | null = null;
  try {
    stream = await md.getUserMedia({
      audio: { deviceId: { exact: deviceId }, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    const track = stream.getAudioTracks()[0];
    if (!track) return "silent";
    return lifeOfPeak(await peakOf(new Processor({ track }).readable.getReader()));
  } catch {
    return "silent";
  } finally {
    for (const t of stream?.getTracks() ?? []) t.stop();
  }
}

type FrameReader = { read(): Promise<{ value?: any; done: boolean }>; cancel(): Promise<void> };

/** The loudest sample in the first stretch of a capture, ending early the
 *  moment it is plainly live. Zero when nothing arrives in time. */
export async function peakOf(reader: FrameReader, listenMs = LISTEN_MS, giveUpMs = GIVE_UP_MS): Promise<number> {
  let peak = 0;
  let heardMs = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), giveUpMs);
  });
  try {
    while (heardMs < listenMs && peak <= LIVE_PEAK) {
      const step = await Promise.race([reader.read(), gaveUp]);
      if (step === "late" || step.done || !step.value) break;
      const frame = step.value;
      const samples = new Float32Array(frame.numberOfFrames);
      frame.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
      heardMs += (frame.numberOfFrames / frame.sampleRate) * 1000;
      frame.close?.();
      for (let i = 0; i < samples.length; i++) {
        const v = Math.abs(samples[i]!);
        if (v > peak) peak = v;
      }
    }
  } finally {
    if (timer) clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return peak;
}

/** Tests replace the listen and the clock, and start from no verdicts. */
export function __setMicListenForTest(fn: Hear | null, now?: () => number): void {
  hear = fn ?? hearDevice;
  clock = now ?? Date.now;
  verdicts = null;
  judgedAt.clear();
  listening.clear();
  try {
    if (typeof localStorage !== "undefined") localStorage.removeItem(STORE_KEY);
  } catch {}
}
