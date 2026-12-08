// A codecast://server?url=... link waiting for the sign-in screen to confirm
// it. app/+native-intent.tsx sets it; components/auth/ServerSwitch reads it,
// and lib/serverSwitch asks a signed-in person to sign out first. No storage
// and no React Native, so the deep-link handler stays testable under bun.

import { useSyncExternalStore } from 'react';

let pendingLink: string | null = null;
const listeners = new Set<() => void>();

export function setPendingServerLink(url: string | null): void {
  pendingLink = url;
  listeners.forEach((l) => l());
}

export function getPendingServerLink(): string | null {
  return pendingLink;
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function usePendingServerLink(): string | null {
  return useSyncExternalStore(subscribe, getPendingServerLink, getPendingServerLink);
}
