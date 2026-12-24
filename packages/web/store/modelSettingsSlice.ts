// What a person set about models: the default for each agent client, and which
// models they star, hide and order in the pickers. Both live on currentUser (a
// localFirst singleton) and ride `dispatch` to the side effect of the same name
// (convex/dispatchSettings.ts).
import { action } from "./mutativeMiddleware";
import { applyModelPreferenceOp, type ModelPreferenceOp, type ModelPreferences } from "@codecast/shared/contracts/modelPreferences";

export type ModelSettingsSliceActions = {
  setDefaultModel: (agentClient: string, model: string | null) => void;
  setModelPreference: (agentClient: string, op: ModelPreferenceOp) => void;
};

type ModelDraft = { currentUser: unknown };

export function createModelSettingsSlice(): ModelSettingsSliceActions {
  return {
    // The viewer's codecast-wide default model for one agent client
    // (users.default_models, applied server-side at launch). currentUser is a
    // localFirst singleton, so the pin holds until the echo and rolls back if
    // the server refuses.
    setDefaultModel: action(function (this: ModelDraft, agentClient: string, model: string | null) {
      if (!this.currentUser) return;
      const next: Record<string, string> = { ...((this.currentUser as any).default_models ?? {}) };
      if (model === null) delete next[agentClient];
      else next[agentClient] = model;
      (this.currentUser as any).default_models = next;
    }),

    // One operation on a client's starred, hidden and ordered models
    // (users.model_preferences, applied by applyModelPreference in both apps).
    // The operation, never the list, goes to the server, which applies it to the
    // row it holds (a device that never saw another's arrangement cannot erase it).
    // Paints currentUser now with the same function the server runs. An operation
    // it refuses (a full list) leaves the row as it is, still goes out, and the
    // server's refusal comes back as the standard dispatch toast.
    setModelPreference: action(function (this: ModelDraft, agentClient: string, op: ModelPreferenceOp) {
      if (!this.currentUser) return;
      const stored: ModelPreferences = (this.currentUser as any).model_preferences ?? {};
      let result;
      try {
        result = applyModelPreferenceOp(stored[agentClient], op);
      } catch {
        return;
      }
      const next: ModelPreferences = { ...stored };
      if (result) next[agentClient] = result;
      else delete next[agentClient];
      (this.currentUser as any).model_preferences = next;
    }),
  };
}
