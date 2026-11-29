// The mark for a decision holding an answer the person typed and has not sent
// (hasTypedDecisionDraft): on its Decisions list row and on its session's
// inbox card, in the colour and shape the composer's kept draft uses.
export function DecisionDraftMark() {
  return (
    <span data-decision-draft title="You typed an answer here and have not sent it. Open it to send."
      className="flex-shrink-0 px-1 py-[1px] rounded text-mark font-medium uppercase tracking-wide bg-sol-yellow/15 text-sol-yellow border border-sol-yellow/30">
      Draft
    </span>
  );
}
