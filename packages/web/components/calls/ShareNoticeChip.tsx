import { useState } from "react";
import { MonitorUp, X } from "lucide-react";
import type { ParticipantTile } from "../../lib/calls/callMedia";
import { seenShares, shareToJoin } from "../../lib/calls/shareNotice";

/** Someone else started sharing their screen: on the float's call card, who
 *  is sharing and a way onto the stage, which shows a share first. Nothing
 *  moves on its own; the person jumps or dismisses. It goes when the share
 *  ends, and a share jumped to or dismissed does not come back. */
export function ShareNoticeChip({ tiles, onOpen }: { tiles: ParticipantTile[]; onOpen: () => void }) {
  const [, redraw] = useState(0);
  const share = shareToJoin(tiles, seenShares);
  if (!share) return null;
  const done = () => {
    seenShares.add(share.key);
    redraw((n) => n + 1);
  };
  const who = share.name.split(" ")[0];
  return (
    <span className="engagement-card-share animate-in zoom-in-75 fade-in duration-150 motion-reduce:animate-none" role="status">
      <button
        type="button"
        className="engagement-card-share-jump"
        data-card-action="jump-to-share"
        onClick={() => {
          done();
          onOpen();
        }}
        title={`${share.name} is sharing their screen. Open the call to see it`}
      >
        <MonitorUp className="h-3.5 w-3.5" />
        {who} is sharing · Jump to share
      </button>
      <button
        type="button"
        className="engagement-card-share-dismiss"
        data-card-action="dismiss-share"
        aria-label="Dismiss"
        title="Dismiss: stay where you are"
        onClick={done}
      >
        <X className="h-3 w-3" />
      </button>
    </span>
  );
}
