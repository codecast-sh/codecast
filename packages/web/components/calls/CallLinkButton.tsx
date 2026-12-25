// The one way to copy a link into a call: a turn, a passage, the summary, an
// action item or a full-notes topic section. Every one is a CallAnchor, so the
// link it copies is the same one the page lands on (callAnchorHref / parseCallAnchor).
import { Check, Link2 } from "lucide-react";
import type { CallAnchor } from "@codecast/shared/contracts";
import { tActive } from "@codecast/shared/i18n";
import { useCopy } from "../../hooks/useCopy";
import { callLinkUrl } from "../../lib/calls/callLinks";
import { copyText } from "../../lib/copyText";

/** A hover-revealed link glyph. Its parent carries `group`; the click never
 *  reaches the row under it (a turn click selects, a head click folds). */
export function CallLinkButton({
  callId,
  anchor,
  title,
  className = "",
}: {
  callId: string;
  anchor: CallAnchor;
  title: string;
  className?: string;
}) {
  // tActive, not useT: a transcript draws one of these per turn, and the words
  // are only read in the moment after a press.
  const { state, copy: run } = useCopy((text) => copyText(text, tActive("Link copied")));
  const copied = state === "copied";
  const copy = () => void run(() => callLinkUrl(callId, anchor));
  return (
    <span
      role="button"
      tabIndex={0}
      title={copied ? tActive("Link copied") : title}
      aria-label={title}
      onClick={(e) => {
        e.stopPropagation();
        copy();
      }}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        copy();
      }}
      className={`inline-flex shrink-0 cursor-pointer items-center rounded p-0.5 transition-opacity focus:opacity-100 group-hover:opacity-100 ${
        copied ? "text-sol-green opacity-100" : "text-sol-text-dim opacity-0 hover:text-sol-cyan"
      } ${className}`}
    >
      {copied ? <Check className="h-3 w-3" /> : <Link2 className="h-3 w-3" />}
    </span>
  );
}
