// Fields of the `secrets` table kept out of schema.ts (docs/architecture/vault.md).
import type { LoginPayload } from "@codecast/shared/contracts/secrets";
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
};

export const valueFieldValidators = {
  fingerprint: v.optional(v.string()),
  value_digest: v.optional(v.string()),
  signin_expires_at: v.optional(v.number()),
  has_otp: v.optional(v.boolean()),
};

const LOGIN_FIELDS = ["username", "password", "totp_seed", "url"] as const;

/** A login rotate changes only the fields it names: an absent field keeps its stored value, an empty one clears it. */
export function mergeLogin(stored: LoginPayload, raw: unknown): unknown {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
  const next: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const k of LOGIN_FIELDS) if (next[k] === undefined && stored[k] !== undefined) next[k] = stored[k];
  return next;
}
