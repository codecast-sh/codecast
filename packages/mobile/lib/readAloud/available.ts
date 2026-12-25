// Whether this binary can play a clip, and the two native modules it takes
// to: expo-audio (already shipped) and expo-file-system (arrives with expo).
// Both load through optionalNative on first use, so a JS bundle that outlives
// the binary it was written for still starts. Where either is missing the
// action is absent. Kept apart from the player so Settings can ask without
// loading the player.
import { optionalNative } from '../optionalNative';

let audio: typeof import('expo-audio') | null | undefined;
export function getAudio() {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (audio === undefined) audio = optionalNative('ExpoAudio', () => require('expo-audio'));
  return audio;
}
export type FileSystemModule = {
  File: new (...parts: unknown[]) => { uri: string; create(o?: { overwrite?: boolean }): void; write(c: Uint8Array): void; delete(): void };
  Directory: new (...parts: unknown[]) => { exists: boolean; create(o?: { idempotent?: boolean; intermediates?: boolean }): void; delete(): void };
  Paths: { cache: unknown };
};
let fileSystem: FileSystemModule | null | undefined;
export function getFileSystem(): FileSystemModule | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (fileSystem === undefined) fileSystem = optionalNative('FileSystem', () => require('expo-file-system') as FileSystemModule);
  return fileSystem;
}

/** The folder in the cache that holds a clip while it plays, and nothing else. */
export const CLIP_FOLDER = 'read-aloud';

let swept = false;
/**
 * Delete what an earlier run of the app left in the clip folder (a clip is
 * deleted when it ends, but a run that was killed while one played could not).
 * Runs once per process: the app calls it at start, and the first clip of the
 * process calls it too, so it has run before anything can play. Never throws:
 * with no file module, or a folder that will not go, it does nothing and the
 * next start tries again.
 */
export function clearReadAloudClips(): void {
  if (swept) return;
  swept = true;
  try {
    const fs = getFileSystem();
    if (!fs) return;
    const dir = new fs.Directory(fs.Paths.cache, CLIP_FOLDER);
    if (dir.exists) dir.delete();
  } catch {}
}

/** Whether this binary can play a clip: the action shows only then. */
export function readAloudAvailable(): boolean {
  return !!getAudio() && !!getFileSystem();
}


/** For tests: load the modules again. */
export function _resetReadAloudModulesForTests(): void {
  audio = undefined;
  fileSystem = undefined;
  swept = false;
}
