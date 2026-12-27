import { useCallback, useReducer, useSyncExternalStore } from "react";
import { useConvex } from "convex/react";
import { useAuthToken } from "@convex-dev/auth/react";
import { useWatchEffect } from "./useWatchEffect";
import { useSignInPending } from "./useServerAuthSettled";
import { holdClosedPicture, peekClosedPicture, retryClosedPicture, type ClosedPicture } from "../lib/closedPictures";

/** What a closed picture is asked for with, wherever it is drawn: the server, the sign-in, and whether that is still being renewed. */
export function usePictureSignIn(): { server: string; jwt: string | null; pending: boolean } {
  return { server: useConvex()?.url ?? "", jwt: useAuthToken() ?? null, pending: useSignInPending() };
}

/**
 * A closed picture for the person signed in here. `token` null means the
 * picture is an ordinary one: nothing is asked. Pass `onScreen` false until the
 * picture is near the screen, so a long thread asks only for what is read.
 */
export function useClosedPicture(token: string | null, onScreen = true): { picture: ClosedPicture; retry: () => void } {
  const { server, jwt, pending } = usePictureSignIn();
  const subscribe = useCallback(
    (tell: () => void) => (token && jwt && onScreen ? holdClosedPicture(server, token, jwt, tell) : () => {}),
    [server, token, jwt, onScreen],
  );
  const read = useCallback(() => peekClosedPicture(token ?? "", jwt, pending), [token, jwt, pending]);
  const picture = useSyncExternalStore(subscribe, read, read);
  const retry = useCallback(() => { if (token && jwt) retryClosedPicture(server, token, jwt); }, [server, token, jwt]);
  return { picture, retry };
}

/** Several at once, for a document drawn whole (the phone's canvas). `tokens` empty asks nothing. */
export function useClosedPictures(tokens: readonly string[]): ClosedPicture[] {
  const { server, jwt, pending } = usePictureSignIn();
  const [, tell] = useReducer((n: number) => n + 1, 0);
  const key = tokens.join(" ");
  useWatchEffect(() => {
    if (!jwt || !key) return;
    const releases = key.split(" ").map((token) => holdClosedPicture(server, token, jwt, tell));
    return () => { for (const release of releases) release(); };
  }, [server, jwt, key]);
  return tokens.map((token) => peekClosedPicture(token, jwt, pending));
}
