// Fields of the `secrets` table kept out of schema.ts (docs/architecture/vault.md).
import { v } from "convex/values";
import { secretAccessValidator } from "../vaultAccessSchema";

export const secretExtraFields = {
  // Asked again for a new value: an agent's copy stopped working (`cast vault
  // request <name> --why` on a ready secret). The value stays in use until a
  // rotate or fill answers it, which wakes every session in `from`.
  renewal: v.optional(v.object({ why: v.string(), by: v.id("users"), at: v.number(), from: v.array(v.id("conversations")) })),
  // A keyed hash of the value (lib/secretDigest.ts), so the same value under another name is found without decrypting.
  value_digest: v.optional(v.string()),
  // Who may use and manage it (shared/contracts/secretAccess.ts). Absent:
  // everyone in the team manages it. A personal secret never carries one.
  access: v.optional(secretAccessValidator),
  // When a narrowing took use from someone recorded as holding the current
  // value (a read, a sign-in, a daemon copy or a reveal). Cleared only by a
  // different value; a kept version carries its own copy, so a restore puts it back.
  exposed_at: v.optional(v.number()),
  // People who asked to use it while it was locked to them (`cast vault
  // request` on a locked name), one entry each: why, which session waits, and
  // the decision their secret's managers answer. A declined entry stays
  // `declined_at` for a day so the same person's agents do not ask again at once.
  access_asks: v.optional(v.array(v.object({
    by: v.id("users"),
    why: v.string(),
    at: v.number(),
    from: v.optional(v.id("conversations")),
    decision_id: v.optional(v.id("session_decisions")),
    declined_at: v.optional(v.number()),
  }))),
};
