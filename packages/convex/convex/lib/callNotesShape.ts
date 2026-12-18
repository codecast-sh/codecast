// The stored shape of a call's full notes (lib/callNotes). A leaf, so the
// schema reads it without loading the model client.

import { v, type Infer } from "convex/values";
import { formatCallNotes, type CallNotes } from "@codecast/shared/contracts/callNotes";

export { formatCallNotes, type CallNotes };

const cited = { at: v.optional(v.number()) };
export const callNotesValidator = v.object({
  brief: v.string(),
  overview: v.string(),
  topics: v.array(
    v.object({ title: v.string(), gist: v.string(), points: v.array(v.string()), from: v.number(), to: v.number() }),
  ),
  decisions: v.array(v.object({ text: v.string(), by: v.optional(v.string()), ...cited })),
  open_questions: v.array(v.object({ text: v.string(), raised_by: v.optional(v.string()), ...cited })),
  disagreements: v.array(
    v.object({ topic: v.string(), positions: v.array(v.object({ who: v.string(), view: v.string() })), ...cited }),
  ),
  facts: v.array(v.object({ label: v.string(), value: v.string(), ...cited })),
});
// The shared type is the one the apps and the CLI read; this keeps the
// stored shape and it from drifting apart.
const _sameShape: [CallNotes, Infer<typeof callNotesValidator>] = [{} as Infer<typeof callNotesValidator>, {} as CallNotes];
void _sameShape;
