// The Feed's previous/next control on a conversation the Feed opened
// (ct-105723): its place in the Feed's order, one press to the neighbouring
// conversation, and the way back to the Feed it came from. Renders nothing
// for a conversation opened from anywhere else (lib/feedTrail).
import { useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Rss } from "lucide-react";
import { feedPlaceOf, stepFeedTrail, useFeedTrail, type FeedTrailItem } from "../lib/feedTrail";
import { usePaneShortcutAction } from "../shortcuts/ShortcutProvider";
import { withShortcut } from "../shortcuts/registry";

const BTN = "inline-flex h-6 w-6 items-center justify-center rounded text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text";

function Step({ item, label, action, children }: { item: FeedTrailItem | null; label: string; action: "feed.next" | "feed.prev"; children: React.ReactNode }) {
  if (!item) {
    return <button type="button" disabled aria-label={label} className={`${BTN} opacity-30 pointer-events-none`}>{children}</button>;
  }
  return (
    <Link href={`/conversation/${item.id}`} aria-label={label} title={withShortcut(`${label}: ${item.title || "Untitled"}`, action)} onClick={() => stepFeedTrail(item.id)} className={BTN}>
      {children}
    </Link>
  );
}

export function FeedStepper({ conversationId }: { conversationId: string }) {
  const place = feedPlaceOf(useFeedTrail(), conversationId);
  const router = useRouter();
  const go = useCallback((item: FeedTrailItem | null | undefined) => {
    if (!item) return false;
    stepFeedTrail(item.id);
    router.push(`/conversation/${item.id}`);
  }, [router]);
  usePaneShortcutAction("feed.next", useCallback(() => (place ? go(place.next) : false), [place, go]));
  usePaneShortcutAction("feed.prev", useCallback(() => (place ? go(place.prev) : false), [place, go]));
  if (!place) return null;
  return (
    <div className="inline-flex shrink-0 items-center gap-0.5 rounded-md border border-sol-border/40 px-0.5" data-feed-stepper>
      <Link href={place.from} aria-label="Back to Feed" title="Back to Feed" className={BTN}>
        <Rss className="h-3.5 w-3.5" />
      </Link>
      <Step item={place.prev} label="Previous in Feed" action="feed.prev"><ChevronLeft className="h-4 w-4" /></Step>
      <span className="px-1 text-xs tabular-nums text-sol-text-muted">{place.index + 1} of {place.total}</span>
      <Step item={place.next} label="Next in Feed" action="feed.next"><ChevronRight className="h-4 w-4" /></Step>
    </div>
  );
}
