const WORDS = { top: "Scroll to top", bottom: "Scroll to bottom" };
const CANCEL_WORDS = { top: "Cancel jump to top", bottom: "Cancel jump to bottom" };
const ARROW = { top: "M5 10l7-7m0 0l7 7m-7-7v18", bottom: "M19 14l-7 7m0 0l-7-7m7 7V3" };

/**
 * One of the two round buttons beside a transcript that take the reader to an
 * edge of it. `shown`: there is somewhere to go. `jumping`: a jump to this edge
 * is in flight, and a press cancels it. `loading`: more is being fetched past
 * this edge.
 */
export function JumpEdgeButton({ edge, shown, jumping, loading, onPress }: { edge: "top" | "bottom"; shown: boolean; jumping: boolean; loading: boolean; onPress: () => void }) {
  const live = shown || jumping;
  return (
    <button
      onClick={onPress}
      className={`group p-1.5 sm:p-2 rounded-full bg-sol-bg-alt border border-sol-border shadow-lg transition-all hover:bg-sol-cyan hover:text-white ${live ? "opacity-100" : "opacity-0 pointer-events-none"}`}
      tabIndex={live ? undefined : -1}
      aria-hidden={live ? undefined : true}
      aria-label={(jumping ? CANCEL_WORDS : WORDS)[edge]}
      title={jumping ? "Cancel" : undefined}
    >
      {loading || jumping ? (
        <>
          {/* Spinner by default; a cancel (×) on hover, since a press aborts the jump in flight. */}
          <svg className="w-4 h-4 sm:w-5 sm:h-5 animate-spin group-hover:hidden" viewBox="0 0 24 24" fill="none">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <svg className="w-4 h-4 sm:w-5 sm:h-5 hidden group-hover:block" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
          </svg>
        </>
      ) : (
        <svg className="w-4 h-4 sm:w-5 sm:h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={ARROW[edge]} />
        </svg>
      )}
    </button>
  );
}
