// users.model_preferences: a person's starred, hidden and ordered models per
// agent client (shared/contracts/modelPreferences.ts holds the rule and the
// bounds; users.updateModelPreference applies them on every write). The field
// lives here to keep schema.ts at its line cap. A leaf: only the validator library.
import { v } from "convex/values";

export const userModelPreferenceFields = {
  // Per agent client id: the model option keys this user starred (listed
  // first), hid (left out of the picker, still found by search) and dragged
  // into an order. Absent means the client's own list, untouched.
  model_preferences: v.optional(v.record(v.string(), v.object({
    starred: v.optional(v.array(v.string())),
    hidden: v.optional(v.array(v.string())),
    order: v.optional(v.array(v.string())),
  }))),
};
