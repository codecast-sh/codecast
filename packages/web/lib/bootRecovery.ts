import { isChunkLoadError, tryReloadForStaleChunk } from "./chunkReloadGuard";
import { scheduleVoiceHostReload } from "./voiceHostRecovery";
import { isCallPanelWindow } from "./windowRole";

// The app's own chunk did not load, so nothing that recovers a stale page (the
// error boundary, the preload listener boot.tsx installs) exists yet. A window
// somebody looks at reloads once and then keeps the static shell's Reload
// button. The call window is hidden and has no one to press it: it keeps
// trying, on the same widening wait as after a crash.
export function recoverFailedBoot(error: unknown): void {
  if (isCallPanelWindow()) scheduleVoiceHostReload();
  else if (isChunkLoadError(error instanceof Error ? error.message : String(error))) tryReloadForStaleChunk();
  // Still an unhandled failure for whoever reads the console or the reporter.
  throw error;
}
