// The per-person switches for what the app does with the voice, as validators
// for the users table (schema.ts spreads them in). A leaf: no function here.
import { v } from "convex/values";

export const voiceFeatureFields = {
  // Whether this person may dictate into text boxes (dictation.ts). Absent is off.
  dictation_enabled: v.optional(v.boolean()),
  // Read aloud (dictation.ts): "on" shows the action on a reply. Absent is off.
  read_aloud: v.optional(v.literal("on")),
  // Read new replies (dictation.ts): "on" also reads an agent's finished reply as it arrives in the conversation that is open. Only
  // counts while read_aloud is on, and a separate field so a client that knows only read_aloud keeps working. Absent is off.
  read_aloud_replies: v.optional(v.literal("on")),
};
