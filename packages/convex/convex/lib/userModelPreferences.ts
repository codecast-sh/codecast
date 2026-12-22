// users.model_preferences, with the model-related fields beside it (default_models,
// pinned_agents): a person's starred, hidden and ordered models per
// agent client (shared/contracts/modelPreferences.ts holds the rule and the
// bounds; users.updateModelPreference applies them on every write). The field
// lives here to keep schema.ts at its line cap. A leaf: only the validator library.
import { v } from "convex/values";

export const userModelPreferenceFields = {
  // Codecast-owned default model per agent client (client id → shared-contract
  // option key, e.g. { claude: "fable" }). enqueueStartSession applies it when
  // a launch carries no explicit per-session model, so every managed session
  // launches with an explicit model flag and the agent's own saved default —
  // a file any /model one-shot can rewrite — never decides. Set from the
  // model picker's "Set as default"; validated against findModelOption.
  default_models: v.optional(v.record(v.string(), v.string())),
  // Per agent client id: the model option keys this user starred (listed
  // first), hid (left out of the picker, still found by search) and dragged
  // into an order. Absent means the client's own list, untouched.
  model_preferences: v.optional(v.record(v.string(), v.object({
    starred: v.optional(v.array(v.string())),
    hidden: v.optional(v.array(v.string())),
    order: v.optional(v.array(v.string())),
  }))),
  // The agent clients this user's pickers show (registry ids). Absent means
  // the registry default (pinnedAgentIds in shared/contracts/agentClients).
  pinned_agents: v.optional(v.array(v.string())),
  // The registry ids pinned_agents was chosen from, written with it. A client
  // missing here was added later and follows its own default.
  pinned_agents_known: v.optional(v.array(v.string())),
};
