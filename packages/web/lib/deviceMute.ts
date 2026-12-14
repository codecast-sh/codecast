import { useSyncExternalStore } from "react";
import { bridge, isElectron } from "./desktop";

// Mute this device. The setting belongs to the desktop shell
// (packages/electron/deviceMute.js), in this machine's own settings.json: the
// roaming client prefs would carry it to every other machine of the person's.
// The shell mutes every webContents and posts banners silent, which is the
// real gate. This copy lets the web side skip what is pointless on a machine
// nobody can hear: a cue, and a seat in a teammate's walkie burst (the door
// would otherwise open the microphone and tell the speaker they were heard).

let muted = false;
let started = false;
const listeners = new Set<() => void>();

function emit(next: boolean) {
  if (next === muted) return;
  muted = next;
  for (const l of listeners) l();
}

function start() {
  if (started || !isElectron()) return;
  started = true;
  bridge("onDeviceMutedChanged")?.(emit);
  void bridge("getDeviceMuted")?.().then((v) => emit(v === true), () => {});
}

/** Whether this build can mute the device: the desktop app, from the release
 *  that added it. A browser tab has its own mute in the browser. */
export function canMuteDevice(): boolean {
  return isElectron() && !!bridge("setDeviceMuted");
}

export function isDeviceMuted(): boolean {
  start();
  return muted;
}

export function setDeviceMuted(next: boolean) {
  emit(next);
  if (isElectron()) void bridge("setDeviceMuted")?.(next).then((v) => emit(v === true), () => {});
}

function subscribe(l: () => void) {
  start();
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useDeviceMuted(): boolean {
  return useSyncExternalStore(subscribe, isDeviceMuted, () => false);
}
