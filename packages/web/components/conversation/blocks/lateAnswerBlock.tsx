// An answer to a plan or a question that arrived after what it answered had gone:
// nothing was pressed, and the words written with it are kept here whole.
import { AlertTriangle } from "lucide-react";
import type { LateAnswerNotice } from "@codecast/shared/contracts/lateAnswer";
import { useLateAnswerResend } from "../../../hooks/useLateAnswerResend";
import { useMountEffect } from "../../../hooks/useMountEffect";
import { formatFullTimestamp, formatRelativeTime } from "../../../lib/conversationFormat";
import { noteCallRefused } from "../../../lib/lateRefusals";
import { Button } from "../../ui/button";

export function LateAnswerBlock({ notice, conversationId, timestamp }: { notice: LateAnswerNotice; conversationId?: string; timestamp?: number }) {
  "use no memo"; // formatRelativeTime() reads the clock as this renders; compiled, the time shown would stop moving.
  const { offered, sent, send } = useLateAnswerResend(notice.notes, conversationId, timestamp);
  // The card that sent the refused answer is open again.
  useMountEffect(() => { if (notice.call && timestamp) noteCallRefused(notice.call, timestamp); });
  return (
    <div data-late-answer className="mb-3 rounded border-l-2 border-sol-orange/50 bg-sol-orange/5 px-3 py-2 text-xs" data-cc-row="error" data-cc-row-tone="warn">
      <div className="flex min-w-0 items-center gap-2" data-cc-row-head>
        <AlertTriangle data-cc-row-icon aria-hidden className="h-3.5 w-3.5 shrink-0 text-sol-orange" />
        <span data-cc-row-verb className="shrink-0 text-sol-orange">Not sent</span>
        <span data-cc-row-text title={notice.said} className="min-w-0 flex-1 truncate text-sol-text-muted">{notice.said}</span>
        {offered && (
          <span data-cc-row-actions>
            <Button type="button" size="sm" variant="outline" disabled={sent} onClick={send}>{sent ? "Sent" : "Send again"}</Button>
          </span>
        )}
        {timestamp && <span data-cc-row-meta className="shrink-0 text-meta text-sol-text-dim" title={formatFullTimestamp(timestamp)}>{formatRelativeTime(timestamp)}</span>}
      </div>
      {notice.notes && <div data-cc-row-detail className="mt-1.5 max-h-96 overflow-auto whitespace-pre-wrap break-words text-sol-text-secondary">{notice.notes}</div>}
    </div>
  );
}
