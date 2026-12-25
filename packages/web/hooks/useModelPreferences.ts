// The viewer's model picks per agent client, live from the store: the pinned
// default (users.default_models) and the starred, hidden and ordered models
// (users.model_preferences). The web picker and the phone's sheets both read
// them here, so the rule that applies a preference (applyModelPreference)
// sees the same input on both. Relative imports only: the phone reaches this file.

import { useCallback, useMemo } from "react";
import { modelAgentKey } from "@codecast/shared/contracts";
import {
  modelMoveOp,
  modelStepOp,
  type ClientModelPreference,
  type ModelPreferenceOp,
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
 *  writes that change them. Each write is an operation (star, hide, move):
 *  it paints the store now and the server applies it to the row it holds, so
 *  this window's copy being behind another device's never erases anything. */
export function useModelPreference(agentType: string | undefined) {
  const clientId = modelAgentKey(agentType);
  const pref = useInboxStore(
    (s) => ((s as any).currentUser?.model_preferences ?? {})[clientId] as ClientModelPreference | undefined,
  );
  const send = useCallback((op: ModelPreferenceOp | undefined) => {
    if (op) useInboxStore.getState().setModelPreference(clientId, op);
  }, [clientId]);
  return useMemo(() => ({
    pref,
    star: (key: string, on: boolean) => send({ op: on ? "star" : "unstar", key }),
    hide: (key: string, on: boolean) => send({ op: on ? "hide" : "show", key }),
    move: (shown: readonly string[], key: string, beforeKey: string | null) => send(modelMoveOp(pref, shown, key, beforeKey)),
    step: (shown: readonly string[], key: string, dir: 1 | -1) => send(modelStepOp(pref, shown, key, dir)),
  }), [pref, send]);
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
