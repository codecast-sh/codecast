// This window's id in the view log (session_views.client_id), one for as long
// as the window lives. A leaf, so the presence reporter that writes the log and
// the stopped-here read that must tell its own open row from another device's
// share it. Browser only: a server render has no window to name.
let id: string | null = null;

export function presenceClientId(): string {
  // (randomUUID exists only in a secure context; a LAN dev server is not one.)
  return (id ??= crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
}
