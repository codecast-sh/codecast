// May this page start a sound by itself. A browser refuses one until the person has clicked or typed on the
// page since it loaded, and says so only when a clip is played. The desktop app's windows play without it.
import { isDesktopShell } from "../desktop";

export function pageMayStartSound(): boolean {
  if (isDesktopShell()) return true;
  // A browser that cannot tell (undefined) is asked the old way, by playing.
  return (navigator as { userActivation?: { hasBeenActive: boolean } }).userActivation?.hasBeenActive !== false;
}
