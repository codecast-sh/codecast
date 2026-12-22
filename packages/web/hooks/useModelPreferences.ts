// The viewer's model picks per agent client, live from the store: the pinned
// default (users.default_models) and the starred, hidden and ordered models
// (users.model_preferences). The web picker and the phone's sheets both read
// them here, so the rule that applies a preference (applyModelPreference)
// sees the same input on both. Relative imports only: the phone reaches this file.

import { useCallback, useMemo } from "react";
import { modelAgentKey } from "@codecast/shared/contracts";
import {
  moveModelInOrder,
  stepModelInOrder,
  toggleModelHidden,
  toggleModelStar,
  type ClientModelPreference,
} from "@codecast/shared/contracts/modelPreferences";
import { useInboxStore } from "../store/inboxStore";

/**
 * The user's codecast-wide default model for one agent client, with a
 * local-first setter. The default lives on the user row (users.default_models)
 * and is applied server-side by enqueueStartSession, so every new session
 * launches with an explicit model flag. The store's setDefaultModel action
 * paints currentUser (a localFirst singleton) and dispatches the write; a
 * refusal puts the old pin back and toasts like any dispatch.
 */
export function useDefaultModelPin(agentType: string | undefined) {
  const clientId = modelAgentKey(agentType);
  const defaultKey = useInboxStore(
    (s) => ((s as any).currentUser?.default_models ?? {})[clientId] as string | undefined,
  );
  const setDefault = useCallback((key: string | null) => useInboxStore.getState().setDefaultModel(clientId, key), [clientId]);
  return { defaultKey, setDefault };
}

/** The viewer's starred, hidden and ordered models for one client, and the
 *  writes that change them (each paints the store now and dispatches). */
export function useModelPreference(agentType: string | undefined) {
  const clientId = modelAgentKey(agentType);
  const pref = useInboxStore(
    (s) => ((s as any).currentUser?.model_preferences ?? {})[clientId] as ClientModelPreference | undefined,
  );
  const write = useCallback((next: ClientModelPreference | undefined) => {
    if (next !== pref) useInboxStore.getState().setModelPreference(clientId, next ?? null);
  }, [clientId, pref]);
  return useMemo(() => ({
    pref,
    toggleStar: (key: string) => write(toggleModelStar(pref, key)),
    toggleHidden: (key: string) => write(toggleModelHidden(pref, key)),
    move: (shown: readonly string[], key: string, beforeKey: string | null) => write(moveModelInOrder(pref, shown, key, beforeKey)),
    step: (shown: readonly string[], key: string, dir: 1 | -1) => write(stepModelInOrder(pref, shown, key, dir)),
  }), [pref, write]);
}

/** The keys a picker never hides: the model the session is on and the pinned
 *  default. A session's stored model may be the bare id of a hidden
 *  `provider/model` key (the transcript rollup drops the provider), so that
 *  hidden key stays too. */
export function modelKeepKeys(pref: ClientModelPreference | undefined, ...keys: Array<string | null | undefined>): string[] {
  const own = keys.filter((k): k is string => !!k && k !== "default");
  const bare = (pref?.hidden ?? []).filter((h) => own.some((k) => h.endsWith(`/${k}`)));
  return [...own, ...bare];
}
