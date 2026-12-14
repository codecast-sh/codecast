import { useInboxStore } from "../../store/inboxStore";
import { useInterruptVerdict } from "../../hooks/useSessionCommands";
import { AgentStatusPill } from "./ConversationHeaderBar";
import { useHeaderPlacement } from "../../hooks/useDrawnInSplit";

/**
 * The header's status slot. Normally the agent's status; when this window's
 * last stop went wrong, the verdict takes its place (the press painted the
 * session idle, so the status would say it stopped) with the one action that
 * fixes it: press stop again, or restart a session with no agent to stop,
 * with Force stop beside it for an agent the stop could not reach. While a
 * turn runs, a Stop sits beside the status, where a person looks first.
 * Its own component so the verdict's clock re-renders only this.
 */
const CHIP = "px-1 rounded border text-meta transition-colors";

export function SessionStatusSlot({
  conversationId,
  agentStatus,
  disconnected,
  live,
  onRestart,
  onStop,
  onForceStop,
}: {
  conversationId: string | undefined;
  agentStatus: string | undefined;
  disconnected: boolean;
  live: boolean;
  onRestart: () => void;
  /** Present while a turn runs that this viewer can stop. */
  onStop?: () => void;
  /** Present when this viewer can end the agent process (the session's owner). */
  onForceStop?: () => void;
}) {
  const { row, verdict } = useInterruptVerdict(conversationId);
  // A row the rail draws under Working by its own work, Shipping or Sleeping
  // has the activity chip beside this slot saying its state (DormantWakeChip),
  // so the agent's raw status ("Sleeping" while its workers run) would
  // contradict it: the header says the state once. Elsewhere the pill reads
  // the row's placement, so a "Sleeping" status filed as Needs you says nothing.
  // Stop stays either way: it is a control, not a second statement of state.
  const { drawnInSplit: chipSays, workState } = useHeaderPlacement(conversationId);
  if (!verdict || !row || !conversationId) {
    const pill = chipSays ? null : <AgentStatusPill agentStatus={agentStatus} disconnected={disconnected} live={live} placed={workState} />;
    // Stop is the pill's sibling, never its wrapper: a turn starting or ending
    // then inserts one button rather than re-parenting the pill.
    return (
      <>
        {pill}
        {onStop && <button type="button" data-cc-header-stop onClick={onStop} title="Stop this turn" className={`${CHIP} flex-shrink-0 border-sol-red/40 text-sol-red hover:bg-sol-red/10`}>Stop</button>}
      </>
    );
  }
  const failed = verdict === "failed";
  const act = () => {
    const store = useInboxStore.getState();
    if (failed) {
      store.dismissSessionCommand(row._id);
      onRestart();
    } else {
      void store.sendEscape(conversationId).catch(() => {});
    }
  };
  const tone = failed ? "text-sol-red" : "text-sol-yellow";
  const chip = `${CHIP} ${failed ? "border-sol-red/40 hover:bg-sol-red/10" : "border-sol-yellow/40 hover:bg-sol-yellow/10"}`;
  return (
    <span
      data-cc-conv-status
      data-interrupt-verdict={verdict}
      className={`inline-flex items-center gap-1 px-1 text-meta flex-shrink-0 ${tone}`}
      title={failed ? row.error ?? undefined : "No machine took the stop"}
    >
      <span className={`w-1.5 h-1.5 rounded-full ${failed ? "bg-sol-red" : "bg-sol-yellow"}`} />
      <span className="hidden sm:inline cq-sq3">{failed ? "Stop failed" : "Stop not delivered"}</span>
      <button
        type="button"
        onClick={act}
        className={chip}
      >
        {failed ? "Restart" : "Stop again"}
      </button>
      {onForceStop && (
        <button type="button" data-cc-force-stop onClick={onForceStop} title="End the agent process" className={`${CHIP} border-sol-red/40 text-sol-red hover:bg-sol-red/10`}>
          Force stop
        </button>
      )}
    </span>
  );
}
