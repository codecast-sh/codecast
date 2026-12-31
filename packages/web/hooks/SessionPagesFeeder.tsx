import { memo, useState } from "react";
import { useConvex } from "convex/react";
import { api } from "@codecast/convex/convex/_generated/api";
import type { Id } from "@codecast/convex/convex/_generated/dataModel";
import { useTheme } from "../components/ThemeProvider";
import { isConvexId, useInboxStore } from "../store/inboxStore";
import { useWatchEffect } from "./useWatchEffect";
import { useServerAuthSettled } from "./useServerAuthSettled";
import { applyCollectionFeed } from "./useSyncCollection";
import { usePageEmbedFeed, type PageInfo } from "./usePageInfo";
import { makeCollectionSig } from "../store/wakeSig";
import { whenInputQuiet } from "../lib/inputQuiet";
import { pageSessions, publicPageUrls, warmDocuments, warmGalleries } from "../lib/pageWarm";

const messageCounts = makeCollectionSig<{ message_count?: number }>(s => String(s.message_count ?? 0));

// Only the sync host reads ahead. Followers share the store and the browser
// cache. Membership comes from the gallery index, including links outside
// the local transcript window and publishes that never appeared in a message.
export const SessionPagesFeeder = memo(function SessionPagesFeeder() {
  const authenticated = useServerAuthSettled();
  const viewer = useInboxStore(s => s.currentUser?._id);
  return viewer && authenticated ? <WarmPages key={viewer} viewer={viewer} /> : null;
});

function WarmPages({ viewer }: { viewer: string }) {
  const convex = useConvex();
  const { theme } = useTheme();
  const [groups, setGroups] = useState<string[]>([]);
  useWatchEffect(() => {
    const queue = warmGalleries(
      id => convex.query(api.conversationPages.list, { conversation_id: id as Id<"conversations"> }),
      row => applyCollectionFeed("conversationPages", [row]),
    );
    const documents = warmDocuments(fetch, document);
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    function refresh() {
      timeout = undefined;
      const st = useInboxStore.getState();
      if (st.currentUser?._id !== viewer || document.hidden) return;
      const ids = pageSessions(st.recentVisits, st.warmProtectedIds).filter(isConvexId);
      const slugs = new Set<string>();
      const counts = new Map<string, number>();
      for (const id of ids) {
        counts.set(id, st.sessions[id]?.message_count ?? 0);
        for (const page of (st as any).conversationPages?.[id]?.pages ?? []) slugs.add(page.slug);
      }
      queue.update(counts);
      // artifacts.embedInfo accepts at most 50 distinct slugs per read.
      const all = [...slugs];
      const next: string[] = [];
      for (let i = 0; i < all.length; i += 50) next.push(all.slice(i, i + 50).join(","));
      setGroups(old => old.length === next.length && old.every((g, i) => g === next[i]) ? old : next);
      const pages = all.map(slug => (st as any).pageEmbeds?.[slug] as PageInfo | undefined).filter((p): p is PageInfo => !!p);
      documents.update(publicPageUrls(pages, theme));
    }
    function schedule() {
      if (timeout !== undefined || document.hidden) return;
      timeout = setTimeout(() => { cancel = whenInputQuiet(refresh, 3000); }, 750);
    }
    const unsubscribe = useInboxStore.subscribe((s, prev) => {
      if (s.warmProtectedIds !== prev.warmProtectedIds || s.recentVisits !== prev.recentVisits ||
          (s.sessions !== prev.sessions && messageCounts(s.sessions) !== messageCounts(prev.sessions)) || (s as any).conversationPages !== (prev as any).conversationPages ||
          (s as any).pageEmbeds !== (prev as any).pageEmbeds) schedule();
    });
    document.addEventListener("visibilitychange", schedule);
    const renew = setInterval(schedule, 300_000);
    schedule();
    return () => {
      clearInterval(renew);
      documents.stop();
      queue.stop();
      unsubscribe();
      document.removeEventListener("visibilitychange", schedule);
      clearTimeout(timeout);
      cancel?.();
    };
  }, [viewer, convex, theme]);
  return <>{groups.map(group => <PageGroup key={group} group={group} />)}</>;
}

function PageGroup({ group }: { group: string }) {
  usePageEmbedFeed(group.split(",").map(slug => ({ slug })), "publicOnly");
  return null;
}
