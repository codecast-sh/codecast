import { useState } from "react";
import type { PageAgentChip } from "@codecast/shared/contracts";
import { useWatchEffect } from "./useWatchEffect";
import { pageMetaUrl } from "../lib/publishedPageUrls";

/** The publishing session as ?meta=1 names it; null when its owner hides it. */
export type PageSession = { short_id: string; conversation_id: string | null; title: string | null; short_title: string | null };

export type PageAgent = { state: string; since: number; awaiting_since: number | null; chip: PageAgentChip; session: PageSession | null };

const IDLE_POLL_MS = 30_000;
const ACTIVE_POLL_MS = 5_000;

// The last answer per page, so an embed mounting again (a page moved back from
// the frame pool, a second embed of it) paints the chip at once and waits out
// the poll interval instead of asking the origin again.
const lastRead = new Map<string, { agent: PageAgent | null; at: number }>();
// The ?meta=1 read on the wire per page, so every embed of it that ticks
// meanwhile waits on that one answer instead of sending its own request.
// Resolves to the new state, or undefined when the read failed.
const reading = new Map<string, Promise<PageAgent | null | undefined>>();
function readPageAgent(slug: string): Promise<PageAgent | null | undefined> {
  let pending = reading.get(slug);
  if (pending) return pending;
  pending = (async () => {
    try {
      const res = await fetch(pageMetaUrl(slug), { cache: "no-store" });
      const meta = res.ok ? ((await res.json()) as { agent?: Omit<PageAgent, "session"> | null; session?: PageSession | null }) : null;
      const next = meta?.agent ? { ...meta.agent, session: meta.session ?? null } : null;
      lastRead.set(slug, { agent: next, at: Date.now() });
      return next;
    } catch {
      return undefined; /* enrichment only: keep the last state */
    } finally {
      reading.delete(slug);
    }
  })();
  reading.set(slug, pending);
  return pending;
}
const pollMs = (agent: PageAgent | null) => (agent && agent.chip !== "idle" ? ACTIVE_POLL_MS : IDLE_POLL_MS);

// One poller per page, however many embeds of it are mounted: they share its
// timer and each answer, so two embeds poll at the page's interval, not twice it.
type Poller = { subs: Set<(agent: PageAgent | null) => void>; timer: ReturnType<typeof setTimeout> | null; onVisible: () => void };
const pollers = new Map<string, Poller>();

function arm(slug: string, p: Poller, wait: number): void {
  if (p.timer) clearTimeout(p.timer);
  p.timer = setTimeout(() => void tick(slug, p), Math.max(0, wait));
}

// The first read happens even in a hidden window, so the chip is there when
// the reader looks; the repeats wait for a visible one.
async function tick(slug: string, p: Poller): Promise<void> {
  p.timer = null;
  if (!lastRead.has(slug) || document.visibilityState === "visible") {
    const next = await readPageAgent(slug);
    if (next !== undefined) p.subs.forEach((fn) => fn(next));
  }
  if (pollers.get(slug) === p && !p.timer) arm(slug, p, pollMs(lastRead.get(slug)?.agent ?? null));
}

function subscribePageAgent(slug: string, fn: (agent: PageAgent | null) => void): () => void {
  let p = pollers.get(slug);
  if (!p) {
    const poller: Poller = {
      subs: new Set(),
      timer: null,
      onVisible: () => {
        if (document.visibilityState === "visible" && poller.timer) {
          clearTimeout(poller.timer);
          void tick(slug, poller);
        }
      },
    };
    p = poller;
    pollers.set(slug, p);
    document.addEventListener("visibilitychange", p.onVisible);
    // A recent answer stands until its interval runs out.
    const cached = lastRead.get(slug);
    const wait = cached ? cached.at + pollMs(cached.agent) - Date.now() : 0;
    if (wait > 0) arm(slug, p, wait);
    else void tick(slug, p);
  }
  const poller = p;
  poller.subs.add(fn);
  return () => {
    poller.subs.delete(fn);
    if (poller.subs.size) return;
    if (poller.timer) clearTimeout(poller.timer);
    document.removeEventListener("visibilitychange", poller.onVisible);
    pollers.delete(slug);
  };
}

/** The publishing session of a published page, as the page's own bar shows
 *  it: read from the page's ?meta=1. Polled over HTTP while the embed is
 *  mounted and the window visible, never subscribed: the state derives from
 *  the owner's daemon heartbeats, so a subscription per embed would re-run on
 *  every heartbeat of the owner's whole fleet. Polls faster while the agent
 *  is on the page. Null for a page with no session, a gated page, or until
 *  the first answer. */
/** The name the chip shows for the publishing session: its short name, else its title. */
export function sessionName(agent: PageAgent): string | null {
  return agent.session?.short_title || agent.session?.title || null;
}

export function usePageAgent(slug: string, enabled: boolean): PageAgent | null {
  const [agent, setAgent] = useState<PageAgent | null>(() => lastRead.get(slug)?.agent ?? null);
  useWatchEffect(() => {
    if (!enabled) return;
    return subscribePageAgent(slug, (next) =>
      setAgent((prev) => (prev && next && prev.chip === next.chip && prev.since === next.since && sessionName(prev) === sessionName(next) ? prev : next)),
    );
  }, [slug, enabled]);
  return agent;
}
