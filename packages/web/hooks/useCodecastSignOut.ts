import { useDurableSignOut } from "@platform/auth/web";
import { AUTH_STORAGE_KEYS } from "@/lib/localAuth";
import { purgeDurableAuthValues } from "@/lib/durableAuthStorage";
import { authPrincipal } from "@/lib/authPrincipal";
import { markSignedOut } from "@/lib/signedOutMark";
import { dropKeptPages } from "@/lib/pageBodies";
import { purgeLocalCache } from "@/store/idbCache";
import { clearProtectedInboxMemory } from "@/store/inboxStore";

/**
 * The only supported explicit logout path for the web application.
 *
 * The mark goes first: it tells every window the person asked for this, so none
 * keeps what they had typed (lib/signedOutMark). Then memory, synchronously. The token removal is the boundary every
 * window observes (store/principalBoundary): siblings clear and stop writing
 * on it. Then every copy of the four auth keys goes (@convex-dev/auth rotation
 * intentionally leaves a refresh-token IDB backup), and the disk cache last,
 * awaited: a failed purge still stops the caller from navigating instead of
 * leaving a supposedly signed-out browser with a readable local copy. The
 * cache is unreadable to any other account regardless: hydration serves it
 * only to the account whose user row it holds (idbCache).
 */
export function useCodecastSignOut(): () => Promise<void> {
  return useDurableSignOut({
    keys: AUTH_STORAGE_KEYS,
    purge: purgeDurableAuthValues,
    beforeSignOut: () => {
      markSignedOut(authPrincipal.current());
      clearProtectedInboxMemory();
    },
    afterSignOut: async () => {
      await Promise.all([purgeLocalCache({ reason: "signed-out-by-person" }), dropKeptPages()]);
    },
  });
}
