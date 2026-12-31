// Fencing foreign text before an agent reads it. The implementation lives in
// @platform/fence, shared with the hosted assistant's harness
// (@platform/agent's `untrusted`), so every agent is taught one delimiter and
// every fence has the same defenses. Writers here: `cast cap show`
// (publisher-controlled capability descriptions printed into a terminal an
// agent is reading), the task prompt a spawned run receives, and
// `cast task context`.
export {
  FOREIGN_TEXT_CAPS,
  FOREIGN_TEXT_TRUNCATION_MARKER,
  capForeignText,
  escapeForeignControlChars,
  fenceNonce,
  type FenceOptions,
} from "@platform/fence";
import { fenceForeignText as fenceText, inlineForeignText as inlineText, type FenceOptions } from "@platform/fence";
import { neutralizeFrameTags } from "./frameTags";

// The nonce keeps the text from closing its fence. The tags that say who is
// speaking (frameTags.ts) come out of it too, so nothing inside reads as one.

/** Wrap one foreign string with its provenance (@platform/fence). */
export const fenceForeignText = (text: string, provenance: string, opts?: FenceOptions): string => fenceText(neutralizeFrameTags(text), provenance, opts);

/** One foreign value on one line: a title, an author, a criterion (@platform/fence). */
export const inlineForeignText = (value: unknown): string => neutralizeFrameTags(inlineText(value));

/**
 * Fence only when the text needs it.
 *
 * Builtin capabilities' own descriptions are ours; fencing them would train
 * readers that the delimiter is noise. The rule mirrors the store's trust
 * boundary: anything whose slug is not `builtin/` came from outside.
 */
export function fenceUnlessBuiltin(text: string, slug: string, provenance: string): string {
  return slug.startsWith("builtin/") ? text : fenceForeignText(text, provenance);
}
