// Which way a window's sign-in ended. A sign-out the person asked for leaves
// this mark before the token goes, so every window of the browser, told only
// that the token is gone, wipes the account from the disk whole. With no mark
// the sign-in ended by itself (a password reset, a session removed elsewhere),
// and what the person had typed is kept for them (store/keptInput.ts).
const KEY = "codecast:signed-out";

export function markSignedOut(principal: string | null): void {
  if (principal === null) return;
  try { localStorage.setItem(KEY, principal); } catch { /* storage refused: the wipe that follows still runs here */ }
}

export function askedToSignOut(principal: string): boolean {
  try { return localStorage.getItem(KEY) === principal; } catch { return true; }
}

export function clearSignedOutMark(): void {
  try { localStorage.removeItem(KEY); } catch { /* nothing to clear */ }
}
