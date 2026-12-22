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
export type FileSystemModule = { File: new (...parts: unknown[]) => { uri: string; create(o?: { overwrite?: boolean }): void; write(c: Uint8Array): void; delete(): void }; Paths: { cache: unknown } };
let fileSystem: FileSystemModule | null | undefined;
export function getFileSystem(): FileSystemModule | null {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  if (fileSystem === undefined) fileSystem = optionalNative('FileSystem', () => require('expo-file-system') as FileSystemModule);
  return fileSystem;
}

/** Whether this binary can play a clip: the action shows only then. */
export function readAloudAvailable(): boolean {
  return !!getAudio() && !!getFileSystem();
}


/** For tests: load the modules again. */
export function _resetReadAloudModulesForTests(): void {
  audio = undefined;
  fileSystem = undefined;
}
