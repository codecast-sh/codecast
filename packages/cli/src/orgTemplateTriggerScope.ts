import type { TemplateReceipt } from "./orgTemplateRun.js";

/**
 * The trigger list read for an instance: the triggers armed from its standing
 * session (every routine it created carries its marker) and every one its
 * receipt or the caller names, never the account's whole history of triggers.
 */
export function triggerListScope(receipt: TemplateReceipt | undefined, extra: string[] = []): Record<string, unknown> {
  const refs = receipt ? [...new Set([
    ...Object.values(receipt.routines ?? {}).map((r) => r.triggerId).filter((id): id is string => !!id),
    ...Object.values(receipt.retiredByCutover ?? {}).filter((id): id is string => typeof id === "string"),
    ...extra,
  ])] : extra;
  return receipt?.role?.sessionId ? { originating_conversation_id: receipt.role.sessionId, refs } : refs.length && !receipt ? { refs } : {};
}
