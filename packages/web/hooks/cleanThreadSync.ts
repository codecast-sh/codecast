// Feeds the store's `cleanThreads` (lib/cleanThreadCache): the newest page when
// a role's thread opens or is warmed, an older one as the reader scrolls up.
import { api } from "@codecast/convex/convex/_generated/api";
import { cleanRowReducer } from "@codecast/shared/contracts/cleanThreadRows";
import { dedupeReplayedMessages } from "@codecast/shared/contracts/messageReplay";
import { useInboxStore } from "../store/inboxStore";
import { shareTokenArg } from "../lib/shareTokenScope";
import { cleanThreadEdited, reachesBackOver, withNewestPage, withOlderPage, withReread, type CleanPage, type CleanThreadRow } from "../lib/cleanThreadCache";

/** One read of listCleanMessages, over HTTP or the socket. */
export type CleanRead = (query: any, args: any) => Promise<CleanPage | null>;

// Rows that fill a screen. A role can work for hours without a word to its
// person, so a page may come back thin; the next is asked for at once, up to
// this many times, and each shows as it lands.
const ENOUGH_ROWS = 12;
const MAX_PAGES = 10;

/** How a walk ended: `failed` brought nothing, `stopped` could not read on past what it brought or was held. */
export type CleanWalkEnd = "done" | "failed" | "stopped";

const running = new Map<string, Promise<CleanWalkEnd>>();

export const cleanThreadOf = (id: string): CleanThreadRow | undefined =>
  (useInboxStore.getState() as any).cleanThreads?.[id];

type Walk = "older" | "newest" | "warm" | "reread" | "deleted";

const keyOf = (id: string, what: Walk) => `${id}:${what}`;

const RAW_ROWS = 200;

/** The page before `before` read as stored messages and reduced here, for when the server cannot answer with a clean one. */
async function rawPage(read: CleanRead, id: string, before: number): Promise<CleanPage | null> {
  const page: any = await read(api.conversations.getAllMessages, { conversation_id: id, limit: RAW_ROWS, before_timestamp: before, ...shareTokenArg(id) });
  if (!page?.messages) return null;
  const messages = dedupeReplayedMessages<any>(page.messages);
  const reducer = cleanRowReducer<any>();
  for (let i = messages.length - 1; i >= 0; i--) reducer.push(messages[i]);
  return {
    rows: reducer.rows(),
    next_before: page.has_more_above && messages.length ? messages[0].timestamp : null,
    until: messages[messages.length - 1]?.timestamp ?? null,
    drawable: reducer.drawable,
  };
}

const cleanPage = (read: CleanRead, id: string, before: number | undefined, drawable?: number) =>
  read((api as any).conversations.listCleanMessages, {
    conversation_id: id, ...(before === undefined ? {} : { before }), ...(drawable ? { drawable } : {}), ...shareTokenArg(id),
  });

const viewerId = () => useInboxStore.getState().currentUser?._id;
const write = (row: CleanThreadRow) => useInboxStore.getState().syncTable("cleanThreads", [row]);

async function walk(read: CleanRead, id: string, what: "older" | "newest" | "warm"): Promise<CleanWalkEnd> {
  const viewer = viewerId();
  let shown = 0;
  let newest = what !== "older";
  // The newest page failing leaves the view on its raw tail (useCleanThread).
  // One that fails further back has a place to read on from.
  let raw = false;
  for (let i = 0; i < MAX_PAGES && shown < ENOUGH_ROWS; i++) {
    const asked = cleanThreadOf(id);
    const before = newest ? undefined : asked?.before;
    if (before === null || (!newest && before === undefined)) break;
    const clean = () => cleanPage(read, id, before);
    const page = await (before === undefined || what === "warm" ? clean()
      : raw ? rawPage(read, id, before)
      : clean().catch((err: unknown) => {
        console.warn("[cleanThreadSync] clean page failed, reading raw messages", { id, before, err });
        raw = true;
        return rawPage(read, id, before);
      })).catch((err: unknown) => {
      console.warn("[cleanThreadSync] read failed", { id, before, err });
      return null;
    });
    // Refused, or the window changed hands while it loaded.
    if (!page || viewerId() !== viewer) return newest ? "failed" : "stopped";
    const held = cleanThreadOf(id);
    // A visit and a warm can walk one thread at once. A newest page that took
    // longer than the other walk's never puts the older state back.
    const overtaken = newest && held !== asked && (held?.until ?? 0) > (page.until ?? 0);
    const next = overtaken ? null : before === undefined ? withNewestPage(id, held, page, Date.now()) : withOlderPage(held, before, page);
    if (next) write(next);
    shown += page.drawable;
    // What was held already continues below the newest page, and counts too.
    if (newest && next) shown = Math.max(shown, next.rows.length > page.rows.length ? next.rows.length : 0);
    newest = false;
    // A person opened the thread meanwhile: their own walk brings, or brought, the rest.
    if (what === "warm" && (overtaken || running.has(keyOf(id, "newest")))) break;
  }
  return "done";
}

/** The transcript's revision as this client last heard it. */
export const transcriptRevision = (st: any, id: string): number =>
  Math.max(st.conversations[id]?.transcript_revision ?? 0, st.sessions[id]?.transcript_revision ?? 0);

const REREAD_DRAWABLE = 60;

/**
 * Read a thread again, as far back as it is held, when it was edited or (`deleted`) lost rows. What is held stays
 * on screen, and stays if a read fails, until the new rows can take its place
 * whole. Past MAX_PAGES the rest is let go, and loads again on scroll.
 */
async function reread(read: CleanRead, id: string, deleted: boolean): Promise<CleanWalkEnd> {
  // A visit's own walk may bring all of it up to date.
  await running.get(keyOf(id, "newest"));
  const viewer = viewerId();
  // Another edit can land while this reads, so it looks again before it ends.
  for (let round = 0; round < 3; round++) {
    if (!(deleted && round === 0) && !cleanThreadEdited(cleanThreadOf(id), transcriptRevision(useInboxStore.getState(), id))) break;
    let fresh = null as CleanThreadRow | null;
    for (let i = 0; i < MAX_PAGES && !(fresh && reachesBackOver(fresh, cleanThreadOf(id))); i++) {
      const before: number | undefined = fresh?.before ?? undefined;
      const page: CleanPage | null = await cleanPage(read, id, before, fresh ? REREAD_DRAWABLE : undefined).catch((err: unknown) => {
        console.warn("[cleanThreadSync] reread failed", { id, before, err });
        return null;
      });
      if (!page || viewerId() !== viewer) return "failed";
      fresh = fresh ? withOlderPage(fresh, before!, page) : withNewestPage(id, undefined, page, Date.now());
    }
    if (fresh) write(withReread(cleanThreadOf(id), fresh));
  }
  return "done";
}

function once(read: CleanRead, id: string, what: Walk): Promise<CleanWalkEnd> {
  const key = keyOf(id, what);
  const held = running.get(key);
  if (held) return held;
  const run = (what === "reread" || what === "deleted" ? reread(read, id, what === "deleted") : walk(read, id, what)).finally(() => running.delete(key));
  running.set(key, run);
  return run;
}

/** Bring the thread's newest rows in (or, `older`, the ones before what is held) for the person reading it. One walk per thread and direction at a time. */
export const syncCleanThread = (read: CleanRead, id: string, older = false): Promise<CleanWalkEnd> => once(read, id, older ? "older" : "newest");

/** Replace what is held with what the server has now, after an older row was edited. */
export const rereadCleanThread = (read: CleanRead, id: string): Promise<CleanWalkEnd> => once(read, id, "reread");

/**
 * The same after held rows were deleted. A row's exchange was reduced with it
 * there (an error can stand in for the answer before it), so leaving it out is
 * not enough. A read that began before the deletion may still have the row.
 */
export async function rereadAfterDelete(read: CleanRead, id: string): Promise<CleanWalkEnd> {
  for (const what of ["reread", "deleted"] as const) await running.get(keyOf(id, what));
  return once(read, id, "deleted");
}

/**
 * The same ahead of a visit. A visit never waits on this walk, which reads
 * over the socket behind everything queued there; this one joins a visit's.
 */
export const warmCleanThread = (read: CleanRead, id: string): Promise<CleanWalkEnd> => running.get(keyOf(id, "newest")) ?? once(read, id, "warm");
