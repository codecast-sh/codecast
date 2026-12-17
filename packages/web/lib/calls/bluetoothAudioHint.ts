// Detecting the macOS / Bluetooth Hands-Free Profile (HFP) quality trap.
//
// When a Bluetooth headset (AirPods, Sony WH/WF, Bose, Beats, Jabra) is opened
// as BOTH speaker and microphone, macOS CoreAudio drops the entire Bluetooth
// link from 48 kHz stereo A2DP down to 16 kHz / 8 kHz mono HFP/SCO — making
// everyone else in the huddle sound muffled while capturing through a tiny
// narrowband ear-cup mic. Keeping the headphones for output and switching the
// input to a built-in or USB mic restores full-band 48 kHz audio both ways.

export type DeviceInfoLike = Pick<MediaDeviceInfo, "deviceId" | "label">;

const BLUETOOTH_RE =
  /\(bluetooth\)|\b(airpods|beats|powerbeats|wh-1000x\w*|wf-1000x\w*|linkbuds|quietcomfort|bose\s*(?:nc|700|head|ultra)|jabra\s*evolve|galaxy\s*buds|pixel\s*buds|momentum\s*(?:true|\d)|nothing\s*ear|anker\s*soundcore)\b/i;

// Worn on the ears, as far as a name can say. Narrower than the list above on
// purpose: "(Bluetooth)" is also a conference speakerphone on the table, and a
// brand is also its loudspeakers. A speakerphone's own microphone is the right
// one for it, and the laptop's would hear its loudspeaker.
const HEADPHONES_RE =
  /\b(airpods|beats|powerbeats|wh-1000x\w*|wf-1000x\w*|linkbuds|quietcomfort|bose\s*(?:nc|700|head\w*|ultra)|jabra\s*evolve\w*|galaxy\s*buds|pixel\s*buds|momentum\s*(?:true|\d)|nothing\s*ear|headphones?|headsets?|earbuds?|earphones?)\b/i;
const LOUDSPEAKER_RE = /\b(speaker\w*|speak|pill|soundlink|homepod|soundbar|boombox|conf\w*)\b/i;

export function isHeadphones(label: string | undefined): boolean {
  return !!label && HEADPHONES_RE.test(label) && !LOUDSPEAKER_RE.test(label);
}

const VIRTUAL_MIC_RE =
  /\b(virtual|blackhole|loopback|soundflower|zoomaudio|teamsaudio|vb-cable|ndi\s*audio|loomaudio\w*|krisp\s*microphone|aggregate\s*device)\b/i;

// A phone offered as this computer's microphone. Opening it wakes the phone,
// so it is never the alternative a call reaches for.
const PHONE_MIC_RE = /\b(iphone|ipad)\b/i;

const PREFERRED_LOCAL_MIC_RE =
  /\(built-in\)|\b(macbook|studio\s*display|imac|mac\s*pro|mac\s*mini|built-in|internal|shure|yeti|blue\s*microphones|rode|røde|elgato|wave:\d|scarlett|focusrite|audio-technica|at2020|fifine|hyperx\s*quadcast|samson)\b/i;

export function cleanDeviceLabel(label: string | undefined): string {
  if (!label) return "";
  return label
    .replace(/^(Default|Communications)\s*-\s*/i, "")
    .replace(/\s*\([^()]*\)\s*$/, "")
    .trim();
}

export function isBluetoothAudioDevice(label: string | undefined): boolean {
  if (!label) return false;
  return BLUETOOTH_RE.test(label);
}

function resolveSelected(devices: DeviceInfoLike[], chosenId: string | undefined): DeviceInfoLike | undefined {
  if (devices.length === 0) return undefined;
  if (chosenId) {
    const exact = devices.find((d) => d.deviceId === chosenId);
    if (exact) return exact;
  }
  return devices.find((d) => d.deviceId === "default") ?? devices[0];
}

export type BluetoothHfpConflict = {
  headsetName: string;
  altMic: DeviceInfoLike;
  altMicName: string;
};

/**
 * Returns a one-click alternative microphone when the active mic and speaker
 * both resolve to a Bluetooth headset and a non-Bluetooth physical mic exists.
 */
export function bluetoothHfpConflict(
  mics: DeviceInfoLike[],
  speakers: DeviceInfoLike[],
  chosenMicId?: string,
  chosenSpeakerId?: string,
): BluetoothHfpConflict | null {
  const mic = resolveSelected(mics, chosenMicId);
  const speaker = resolveSelected(speakers, chosenSpeakerId);
  if (!mic?.label) return null;

  const micBt = isBluetoothAudioDevice(mic.label);
  if (!micBt) return null;

  // On Safari (where speakers aren't enumerated), opening a Bluetooth mic still
  // forces HFP whenever that headset is worn; when speakers ARE listed, only
  // flag when the active speaker is also Bluetooth (or shares the headset name).
  const micClean = cleanDeviceLabel(mic.label);
  if (speakers.length > 0 && speaker?.label) {
    const speakerClean = cleanDeviceLabel(speaker.label);
    const sameHeadset =
      isBluetoothAudioDevice(speaker.label) ||
      (!!micClean && !!speakerClean && micClean.toLowerCase() === speakerClean.toLowerCase());
    if (!sameHeadset) return null;
  }

  const candidates = mics.filter(
    (d) =>
      d.deviceId &&
      d.deviceId !== "default" &&
      d.deviceId !== "communications" &&
      d.deviceId !== mic.deviceId &&
      !!d.label &&
      !isBluetoothAudioDevice(d.label) &&
      !VIRTUAL_MIC_RE.test(d.label) &&
      !PHONE_MIC_RE.test(d.label),
  );
  if (candidates.length === 0) return null;

  const altMic =
    candidates.find((d) => PREFERRED_LOCAL_MIC_RE.test(d.label)) ?? candidates[0]!;
  return {
    headsetName: micClean || "Bluetooth headphones",
    altMic,
    altMicName: cleanDeviceLabel(altMic.label) || altMic.label,
  };
}

/** "Follow the OS": the entries a browser lists for the system's own pick. */
export function isOsDeviceEntry(d: Pick<MediaDeviceInfo, "deviceId">): boolean {
  return d.deviceId === "default" || d.deviceId === "communications";
}

/**
 * The microphone a call opens in place of a headset's own while nobody has
 * picked the headset's: a built-in or desk microphone, which leaves the
 * headphones in their full-quality mode. Stricter than the hint above, because
 * nobody is asked: only for headphones (a speakerphone keeps its own), and
 * only a microphone known to be a good one qualifies, never whatever else
 * happens to be plugged in. Null when the headset's microphone is not the
 * trap, or nothing trusted is there.
 */
export function clearMicInstead(
  mics: DeviceInfoLike[],
  speakers: DeviceInfoLike[],
  micId?: string,
  speakerId?: string,
): DeviceInfoLike | null {
  if (!isHeadphones(resolveSelected(mics, micId)?.label)) return null;
  const conflict = bluetoothHfpConflict(mics, speakers, micId, speakerId);
  return conflict && PREFERRED_LOCAL_MIC_RE.test(conflict.altMic.label) ? conflict.altMic : null;
}

/**
 * The listed device a pick of "System default" names, when the default is a
 * headset's microphone: the headset's own entry. Remembered that way, the pick
 * holds against the microphone a call would otherwise prefer.
 */
export function headsetBehindDefault<D extends DeviceInfoLike>(picked: D, present: D[]): D {
  if (!isOsDeviceEntry(picked) || !isBluetoothAudioDevice(picked.label) || !isHeadphones(picked.label)) return picked;
  const name = cleanDeviceLabel(picked.label);
  return present.find((d) => !isOsDeviceEntry(d) && cleanDeviceLabel(d.label) === name) ?? picked;
}
