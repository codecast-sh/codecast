// Per-message quote/comment review UI. Replaces the plain <MessageMarkdown> for
// assistant message bodies.
//
// Comments live in a LEFT-HAND rail, each card vertically aligned to the block it
// annotates. When the centered conversation column has empty margin to its left
// (wide screens), the rail FLOATS in that margin so the text column keeps its
// full width; when the margin is too tight it falls back to an in-flow left
// column that shrinks the text. The message renders as ONE MessageMarkdown (no
// splitting); we measure each quote unit's offset with a ResizeObserver and place
// the cards + the hover handle at those offsets. A "unit" is a top-level block,
// except a bulleted/numbered list, which is split into one unit per <li> so each
// bullet is independently quotable (see lib/quoteUnits).
//
// Cross-component state is in inboxStore's ephemeral review fields; the store
// choreography is in lib/reviewActions.

import React, { memo, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useInboxStore } from "../store/inboxStore";
import type { PendingComment, ReviewVerdict } from "../lib/quoteFormat";
import { VerdictLabel } from "./ReviewVerdictLabel";
import { ProsePlacementChip } from "./comments/AnchorPlacementNote";
import { resolveProseAnchor, type ProsePlacement } from "@codecast/shared/comments";
import { AvatarImg } from "../lib/avatarCache";
import { getQuoteUnits, quoteUnitAt, unitTop } from "../lib/quoteUnits";
import { createReviewComment, exitReviewMode, setBlockVerdict, undoLastVerdict } from "../lib/reviewActions";
import { quoteSelectionIntoReply } from "../lib/quoteSelection";
import { stepReviewBlock } from "../lib/reviewNav";
import { altChordDirection, matchesAction } from "../shortcuts";
import { useCollectionRows } from "../hooks/useCollectionRows";
import { quoteDraftsOn } from "../lib/quoteDraftWire";
import { useCurrentUser } from "../hooks/useCurrentUser";
import { useCommentTools } from "../hooks/useCommentTools";
import { KeyCap } from "./KeyboardShortcutsHelp";
import { useReviewComposer } from "./reviewContext";
import { ChevronLeft, Copy, Forward, Link2, MessageCircle } from "lucide-react";
import { toast } from "sonner";
import { copyToClipboard } from "../lib/utils";
import { messageLink } from "../lib/conversationFormat";
import { openForwardToChat } from "../lib/forwardToChat";
import { parseMessageHash } from "../lib/messageHash";
import { useTeamFeature } from "../lib/teamFeatures";
import { TOOLBAR_BTN, TOOLBAR_SHELL } from "./conversation/toolbarStyles";
import { lazyNamed } from "../lib/lazyNamed";
import { teamCommentCount, type CommentRows } from "../lib/teamCommentCount";

const RightCommentRail = lazyNamed(() => import("./comments/RightCommentRail"), "RightCommentRail");

import { useWatchEffect } from "../hooks/useWatchEffect";
// Comment-rail sizing (px). When the empty left margin is at least MIN, float the
// rail there at whatever width fits (up to MAX) so the text column keeps its full
// width; below MIN there isn't room for a readable rail, so shrink inline instead.
const RAIL_MAX_PX = 240; // 15rem
const RAIL_MIN_PX = 168; // ~10.5rem — narrowest still-readable margin rail
const RAIL_GAP_PX = 40; // gap between rail and text + clearance from the viewport edge

// Right-hand teammate-comment rail (mirror of the left quote rail). Same idea:
// float in the right margin when it fits; otherwise shrink the text into a right
// column so the comments still sit beside the message instead of below it.
const RIGHT_MAX_PX = 300;
const RIGHT_MIN_PX = 188;

type Rect = { top: number; height: number };

// The scroll container the message sits in. The rail's placement is decided by
// the empty space between THIS element's edges and the column, so both the
// measurement and the observer that re-runs it need the same element.
function scrollerOf(el: HTMLElement | null): HTMLElement | null {
  let s: HTMLElement | null = el;
  while (s && getComputedStyle(s).overflowY === "visible") s = s.parentElement;
  return s;
}

type Props = {
  conversationId: string;
  messageId: string;
  content: string;
  renderBlock: (content: string) => React.ReactNode;
  /** A real conversation message: its blocks get a deep link (#msg-<id>.p<n>)
   *  in the gutter menu and land lit when a link to one is opened. */
  linkable?: boolean;
};

// The paragraph link this page load has already landed on, so a virtualized
// remount of the message doesn't scroll back to it.
let landedHash: string | null = null;

/** A row of the quoteDrafts collection (convex quoteDrafts.listForConversation). */
type QuoteRecord = {
  _id: string;
  client_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  block_index: number | null;
  quote: string;
  body: string;
  verdict: "approve" | "cut" | null;
  created_at: number;
  sent_at: number | null;
  sent_to_conversation_id: string | null;
  answered_message_id: string | null;
};
type SentState = { conversationId: string | null; answeredMessageId: string | null };
type RailComment = PendingComment & { sent?: SentState };

const quoteRecordSig = (r: QuoteRecord) => `${r._id}:${r.sent_at ?? ""}:${r.answered_message_id ?? ""}:${r.block_index ?? ""}`;

function sentQuoteItem(r: QuoteRecord): RailComment {
  return {
    id: r.client_id ?? r._id,
    messageId: r.message_id ?? "",
    blockIndex: r.block_index ?? 0,
    quote: r.quote,
    body: r.body,
    createdAt: r.created_at,
    ...(r.verdict ? { verdict: r.verdict } : {}),
    sent: { conversationId: r.sent_to_conversation_id, answeredMessageId: r.answered_message_id },
  };
}

function MessageReviewImpl({ conversationId, messageId, content, renderBlock, linkable }: Props) {
  const scrollToBlock = useReviewComposer()?.scrollToBlock;
  const { user: author } = useCurrentUser();

  const isReviewTarget = useInboxStore((s) => s.reviewMessageId === messageId);
  const activeBlock = useInboxStore((s) => (s.reviewMessageId === messageId ? s.reviewActiveBlock : -1));
  const editingId = useInboxStore((s) => s.reviewEditingId);
  // Opt-in: the gutter "comment" handle (starting a NEW thread on a message) only
  // shows when the user has turned comment tools on. Seeing/replying to existing
  // comments doesn't depend on it.
  const commentsEnabled = useCommentTools();
  const myComments = useInboxStore(
    useShallow((s) => (s.reviewComments[conversationId] ?? []).filter((c) => c.messageId === messageId && !c.image && !c.page)),
  );
  // MODELESS: there is no review mode to enter or exit. Hovering any block always
  // offers Quote/Comment; the rail (and the content-shrink it causes) exists
  // exactly while this message has pending comments — submit/cancel/removing the
  // last comment collapses it back to full width automatically. The keyboard
  // layer (r/arrows/c/q) still uses reviewMessageId, but it's optional sugar.
  // With the quote record on (lib/quoteDraftWire), the quotes already sent
  // from this message stay on the rail, marked sent, then answered. They are
  // the server's rows (quoteDrafts), read-only: the batch holds only what waits.
  const recordOn = useInboxStore(quoteDraftsOn);
  const sentWhere = useCallback(
    (r: QuoteRecord) => recordOn && r.conversation_id === conversationId && r.message_id === messageId && r.sent_at != null,
    [recordOn, conversationId, messageId],
  );
  const sentRecords = useCollectionRows<QuoteRecord>("quoteDrafts", { where: sentWhere, sig: quoteRecordSig });
  const sentQuotes = useMemo(() => {
    const waiting = new Set(myComments.map((c) => c.id));
    return sentRecords.filter((r) => !waiting.has(r.client_id ?? r._id)).map(sentQuoteItem);
  }, [sentRecords, myComments]);
  const railComments = useMemo<RailComment[]>(() => (sentQuotes.length ? [...myComments, ...sentQuotes] : myComments), [myComments, sentQuotes]);
  const engaged = railComments.length > 0;

  // Persisted teammate comments on THIS message drive the right rail. A primitive
  // count keeps the selector cheap (re-renders only when it changes); the anchor
  // lets the gutter handle open the rail on a message that has none yet.
  const teamCount = useInboxStore((s) => teamCommentCount(s.comments as CommentRows, conversationId, messageId));
  const teamAnchor = useInboxStore((s) => s.commentRailAnchor === messageId);
  const rightActive = teamCount > 0 || teamAnchor;

  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const hoverClear = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastHoverTargetRef = useRef<EventTarget | null>(null);
  const lastHoverElRef = useRef<HTMLElement | null>(null);
  const lastHoverIndexRef = useRef<number | null>(null);
  const engagedRef = useRef(engaged);
  engagedRef.current = engaged;
  const lastGutterLRef = useRef<string | null>(null);
  const lastGutterRRef = useRef<string | null>(null);
  const lastMeasuredDimsRef = useRef<{ elW: number; elH: number; regionW: number; regionH: number; scrollerW: number } | null>(null);

  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [hoverTop, setHoverTop] = useState(0);
  const [peekBlock, setPeekBlock] = useState<number | null>(null);
  // The block whose gutter menu is open, and the block a paragraph link just
  // landed on (lit briefly).
  const [menuBlock, setMenuBlock] = useState<number | null>(null);
  const [flashBlock, setFlashBlock] = useState<number | null>(null);
  const chatOn = useTeamFeature("chat");
  const [rects, setRects] = useState<Rect[]>([]);
  const rectsRef = useRef<Rect[]>(rects);
  rectsRef.current = rects;
  const [stackTops, setStackTops] = useState<Record<string, number>>({});
  // Bottom of the last stacked card, reserved as the inline rail's height.
  const [railBottom, setRailBottom] = useState(0);
  // Float the rail in the left margin (content keeps full width) when there's
  // room; otherwise shrink the text column with an in-flow left rail. railPx is
  // the rail width to use in margin mode (clamped to the available margin).
  const [railInMargin, setRailInMargin] = useState(false);
  const [railPx, setRailPx] = useState(RAIL_MAX_PX);
  // Right comment rail placement: "margin" floats in the empty right margin;
  // "column" shrinks the text into a readable right column (only when the text can
  // spare the width); "below" drops clean cards under the message when it's too
  // narrow to sit beside. rightW is the rail/column width.
  const [rightMode, setRightMode] = useState<"margin" | "column" | "below">("below");
  const [rightW, setRightW] = useState(RIGHT_MAX_PX);
  // In margin mode the rail floats absolutely (top:0) in the right margin. If a
  // comment thread is TALLER than its (short) message, the rail overflows below
  // the message — and absolute overflow still grows the scroll CONTAINER's
  // height, so it paints empty scrollable space under the transcript (most
  // visible on the last message). Reserve the rail's height as the row's
  // min-height so the row measures to include it: no overflow, no phantom space.
  const [rightReserveH, setRightReserveH] = useState(0);

  // Measure block offsets while the rail/keyboard nav needs them OR while hovering:
  // the hover handle must track its block live, because content above can reflow
  // after the mouse stops (web font load, syntax highlighting, image settle) and a
  // frozen offset would leave the handle stranded on the block's lower lines.
  const measureActive = engaged || isReviewTarget || hoverIndex !== null || rightActive || menuBlock !== null || flashBlock !== null;

  // Where each quote's block is in the text as it reads now. A doc edited or a
  // plan rewritten under a quote moves its card to the block that still holds
  // the quoted text, or marks it outdated (shared/comments/proseAnchor). Display
  // only: the batch still sends exactly what was quoted.
  const [blockTexts, setBlockTexts] = useState<string[]>([]);
  const placements = useMemo(() => {
    const out = new Map<string, ProsePlacement>();
    if (blockTexts.length === 0) return out;
    for (const c of railComments) {
      if (c.filePath || !c.quote) continue;
      out.set(c.id, resolveProseAnchor({ text: c.quote, index: c.blockIndex }, blockTexts));
    }
    return out;
  }, [railComments, blockTexts]);
  const drawnBlock = useCallback((c: PendingComment) => placements.get(c.id)?.index ?? c.blockIndex, [placements]);

  // Drop a stuck peek highlight: removing a chip via its Remove button unmounts it
  // before onMouseLeave fires, so clear the peek when its block no longer has any
  // comment (or all comments are gone) — otherwise the overlay lingers.
  useWatchEffect(() => {
    if (peekBlock !== null && !railComments.some((c) => drawnBlock(c) === peekBlock)) setPeekBlock(null);
  }, [railComments, peekBlock, drawnBlock]);

  // ----- measure each quote unit's vertical position + available left margin -----
  const measure = useCallback(() => {
    const el = contentRef.current;
    if (!el) return;
    // Batch EVERY DOM geometry read before ANY style write so Blink resolves
    // layout at most once instead of thrashing between reads and CSS custom
    // property writes.
    // Layout-space offsets (offsetTop/offsetHeight), not bounding rects, so the
    // rail cards + hover handle stay aligned under browser zoom — see unitTop.
    const units = getQuoteUnits(el);
    const next = units.map((u) => ({ top: unitTop(el, u), height: u.offsetHeight }));
    rectsRef.current = next;
    // `innerText` forces a synchronous layout per block and is only consumed by
    // prose anchor placement when the left review rail actually has quotes.
    const texts = engagedRef.current ? units.map((u) => u.innerText ?? u.textContent ?? "") : null;

    const elRect = el.getBoundingClientRect();
    const region = containerRef.current;
    let inMargin = false;
    let nextRailPx = RAIL_MAX_PX;
    let inMarginR = false;
    let nextRightW = RIGHT_MAX_PX;
    let nextReserveH = 0;
    let gutterL: string | null = null;
    let gutterR: string | null = null;
    if (region) {
      const scroller = scrollerOf(region);
      const rr = region.getBoundingClientRect();
      const sr = scroller ? scroller.getBoundingClientRect() : null;
      lastMeasuredDimsRef.current = {
        elW: Math.round(elRect.width),
        elH: Math.round(elRect.height),
        regionW: Math.round(rr.width),
        regionH: Math.round(rr.height),
        scrollerW: sr ? Math.round(sr.width) : -1,
      };
      const left = sr ? sr.left : 0;
      const avail = rr.left - left - RAIL_GAP_PX;
      inMargin = avail >= RAIL_MIN_PX;
      if (inMargin) nextRailPx = Math.min(RAIL_MAX_PX, Math.round(avail));

      const clipRight = sr && scroller ? sr.left + scroller.clientLeft + scroller.clientWidth : window.innerWidth;
      gutterL = Math.max(0, Math.round(rr.left - left)) + "px";
      gutterR = Math.max(0, Math.round(clipRight - rr.right)) + "px";

      const availR = (sr ? sr.right : window.innerWidth) - rr.right - RAIL_GAP_PX;
      inMarginR = availR >= RIGHT_MIN_PX;
      if (inMarginR) nextRightW = Math.min(RIGHT_MAX_PX, Math.round(availR));
      const railEl = inMarginR ? (region.querySelector(".cc-rright") as HTMLElement | null) : null;
      nextReserveH = railEl ? railEl.offsetHeight : 0;
    }

    // All reads complete — now apply style writes (only when changed) and state updates.
    if (region && gutterL !== null && gutterR !== null) {
      if (lastGutterLRef.current !== gutterL) {
        lastGutterLRef.current = gutterL;
        region.style.setProperty("--cc-gutter-l", gutterL);
      }
      if (lastGutterRRef.current !== gutterR) {
        lastGutterRRef.current = gutterR;
        region.style.setProperty("--cc-gutter-r", gutterR);
      }
      setRailInMargin(inMargin);
      if (inMargin) setRailPx(nextRailPx);
      setRightMode(inMarginR ? "margin" : "below");
      if (inMarginR) setRightW(nextRightW);
      setRightReserveH(nextReserveH);
    }

    setRects((prev) =>
      prev.length === next.length && prev.every((r, i) => r.top === next[i].top && r.height === next[i].height)
        ? prev
        : next,
    );
    if (texts !== null) {
      setBlockTexts((prev) => (prev.length === texts.length && prev.every((t, i) => t === texts[i]) ? prev : texts));
    }
  }, []);

  // Measure block offsets only while needed (rail open, keyboard nav, or hovering).
  // Idle messages — the common case — do no measurement work; the ResizeObserver
  // below keeps rects fresh against reflow for the whole time the handle is shown.
  // Also clears cached hover element refs when content changes so new DOM nodes
  // re-resolve on the next pointer move.
  useLayoutEffect(() => {
    lastHoverTargetRef.current = null;
    lastHoverElRef.current = null;
    if (measureActive) measure();
  }, [content, measureActive, engaged, measure]);

  useWatchEffect(() => {
    if (!measureActive) return;
    const el = contentRef.current;
    if (!el) return;
    // Watch the SCROLLER, not just the column: the column is max-width capped and
    // centered, so once it reaches that cap a panel toggle or a splitter drag
    // moves it without resizing it — a ResizeObserver on the column alone never
    // fires, and no window resize event accompanies either gesture. The rail
    // would then stay wedged inline on a screen that has since grown wide enough
    // for the margin. Its height changes on every composer growth and can't move
    // the rail, so re-measure only when its WIDTH changes.
    const scroller = scrollerOf(containerRef.current);
    // Seed with the dimensions `useLayoutEffect`'s synchronous `measure()`
    // just observed so initial `ro.observe(...)` callbacks with unchanged sizes
    // don't re-run `measure()` immediately on every hover enter.
    const seen = new WeakMap<Element, { w: number; h: number }>();
    const initial = lastMeasuredDimsRef.current;
    if (initial) {
      seen.set(el, { w: initial.elW, h: initial.elH });
      if (containerRef.current) seen.set(containerRef.current, { w: initial.regionW, h: initial.regionH });
      if (scroller) seen.set(scroller, { w: initial.scrollerW, h: -1 });
    }
    const ro = new ResizeObserver((entries) => {
      let changed = false;
      for (const e of entries) {
        const w = Math.round(e.contentRect.width);
        const h = Math.round(e.contentRect.height);
        const prev = seen.get(e.target);
        if (e.target === scroller) {
          if (!prev || prev.w !== w) {
            seen.set(e.target, { w, h: -1 });
            changed = true;
          }
        } else if (!prev || prev.w !== w || prev.h !== h) {
          seen.set(e.target, { w, h });
          changed = true;
        }
      }
      if (!changed) return;
      measure();
    });
    ro.observe(el);
    if (containerRef.current) ro.observe(containerRef.current);
    if (scroller) ro.observe(scroller);
    // Re-reserve when the comment thread itself grows/shrinks: the rail floats
    // absolutely, so its size changes don't resize containerRef on their own.
    const railEl = containerRef.current?.querySelector(".cc-rright");
    if (railEl) ro.observe(railEl);
    window.addEventListener("resize", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [content, measureActive, measure]);

  // ----- stack rail cards: anchor to their block, push down to avoid overlap -----
  const byPlace = useCallback((a: PendingComment, b: PendingComment) => drawnBlock(a) - drawnBlock(b) || a.createdAt - b.createdAt, [drawnBlock]);
  const sortedComments = useMemo(() => [...myComments].sort(byPlace), [myComments, byPlace]);
  // Every card on the rail, sent quotes included, in the order they stack.
  const railCards = useMemo<RailComment[]>(() => (sentQuotes.length ? [...railComments].sort(byPlace) : sortedComments), [railComments, sentQuotes, sortedComments, byPlace]);

  const restack = useCallback(() => {
    if (!engaged) return;
    const GAP = 8;
    let prevBottom = -Infinity;
    const tops: Record<string, number> = {};
    for (const c of railCards) {
      const anchor = rects[drawnBlock(c)]?.top ?? 0;
      const top = Math.max(anchor, prevBottom + GAP);
      const h = cardRefs.current.get(c.id)?.offsetHeight ?? 90;
      tops[c.id] = top;
      prevBottom = top + h;
    }
    setStackTops((prev) => {
      const same = Object.keys(tops).length === Object.keys(prev).length && Object.entries(tops).every(([k, v]) => prev[k] === v);
      return same ? prev : tops;
    });
    if (Number.isFinite(prevBottom)) setRailBottom(prevBottom + GAP * 2);
  }, [railCards, rects, engaged, drawnBlock]);

  useLayoutEffect(() => { restack(); }, [restack, editingId]);

  // The open editor autosizes its textarea on every keystroke — a height change
  // local to that card, invisible to this component's render cycle — so watch
  // the cards themselves; otherwise the stack (and the footer hanging under it)
  // freezes while the editor grows over it.
  useWatchEffect(() => {
    if (!engaged) return;
    const ro = new ResizeObserver(() => restack());
    cardRefs.current.forEach((el) => ro.observe(el));
    return () => ro.disconnect();
  }, [engaged, restack]);

  const blockText = useCallback((i: number): string => {
    const el = getQuoteUnits(contentRef.current)[i];
    return el ? el.innerText : "";
  }, []);

  const startComment = useCallback(
    (blockIndex: number) => createReviewComment(conversationId, messageId, blockIndex, blockText(blockIndex)),
    [conversationId, messageId, blockText],
  );

  // The open gutter menu closes on a press anywhere outside it, or on Escape.
  useWatchEffect(() => {
    if (menuBlock === null) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element).closest?.("[data-cc-block-actions]")) setMenuBlock(null);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setMenuBlock(null); };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuBlock]);

  const runBlockAction = useCallback((i: number, act: "comment" | "link" | "copy" | "chat") => {
    setMenuBlock(null);
    if (act === "comment") return useInboxStore.getState().openCommentThread(messageId);
    if (act === "copy") {
      copyToClipboard(blockText(i)).then(() => toast.success("Copied")).catch(() => toast.error("Failed to copy"));
      return;
    }
    const url = messageLink(conversationId, messageId, i);
    if (act === "chat") return openForwardToChat({ url, label: "paragraph" });
    copyToClipboard(url).then(() => toast.success("Link to paragraph copied")).catch(() => toast.error("Failed to copy link"));
  }, [conversationId, messageId, blockText]);

  // Land a paragraph link: once the message has scrolled into view, bring its
  // block to the middle of the screen and light it. Runs on mount (a page load
  // or a remount after the virtualizer scrolled here) and on in-page hash moves.
  useWatchEffect(() => {
    if (!linkable) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const land = () => {
      const hash = window.location.hash;
      const target = parseMessageHash(hash);
      if (!target || target.messageId !== messageId || target.block == null || landedHash === hash) return;
      landedHash = hash;
      const block = target.block;
      let tries = 0;
      const attempt = () => {
        const unit = getQuoteUnits(contentRef.current)[block];
        if (unit) {
          unit.scrollIntoView({ block: "center" });
          setFlashBlock(block);
          timer = setTimeout(() => setFlashBlock(null), 2400);
        } else if (tries++ < 10) {
          timer = setTimeout(attempt, 150);
        }
      };
      // Let the conversation's own jump to the message settle first.
      timer = setTimeout(attempt, 350);
    };
    land();
    window.addEventListener("hashchange", land);
    return () => {
      window.removeEventListener("hashchange", land);
      if (timer) clearTimeout(timer);
    };
  }, [linkable, messageId]);

  // ----- hover: track the block under the cursor; keep it alive over the rail -----
  const cancelClear = useCallback(() => {
    if (hoverClear.current) {
      clearTimeout(hoverClear.current);
      hoverClear.current = null;
    }
  }, []);

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    cancelClear();
    const target = e.target as HTMLElement | null;
    if (!target || target === lastHoverTargetRef.current) return;
    if (lastHoverElRef.current && lastHoverElRef.current.contains(target)) {
      lastHoverTargetRef.current = target;
      return;
    }
    const content = contentRef.current;
    if (!content) return;
    // Over the rail / a card / the + button → keep the current hover target.
    if (railRef.current?.contains(target)) return;
    const hit = quoteUnitAt(content, target);
    lastHoverTargetRef.current = target;
    lastHoverElRef.current = hit?.el ?? null;
    if (hit && hit.index !== lastHoverIndexRef.current) {
      lastHoverIndexRef.current = hit.index;
      setHoverIndex(hit.index);
      // Once `measure()` has populated `rects`, the gutter button renders at
      // `rects[i].top` directly — skip the extra `unitTop` layout read.
      if (!rectsRef.current[hit.index]) {
        setHoverTop(unitTop(content, hit.el));
      }
    }
  }, [cancelClear]);

  const handleMouseLeave = useCallback(() => {
    cancelClear();
    hoverClear.current = setTimeout(() => {
      lastHoverTargetRef.current = null;
      lastHoverElRef.current = null;
      lastHoverIndexRef.current = null;
      setHoverIndex(null);
    }, 140);
  }, [cancelClear]);

  // ----- keyboard nav (only while this message is the review target) -----
  // ↑/↓ (j/k, ⌥J/⌥K) walk chunks, crossing into the neighbouring reply at
  // either edge and back into the composer past the last; c/Enter (or n/e) quotes
  // the active block and opens its note (like clicking ❝); x/⌫ removes it; Esc leaves. The
  // outgoing message auto-attaches the batch on send, so there's no submit key.
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (!isReviewTarget) return;
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "TEXTAREA" || tag === "INPUT") return;
      const cur = useInboxStore.getState().reviewActiveBlock;
      const blockComments = myComments.filter((c) => c.blockIndex === cur);
      const key = e.key;
      // `r` quotes the current text selection — the same key the floating
      // selection button advertises. The global conv.review shortcut can't reach
      // us here: this region owns its single-letter keys (data-review-region),
      // so the dispatcher skips it once focus is inside.
      if (key === "r") {
        if (quoteSelectionIntoReply(conversationId)) {
          e.preventDefault();
          return;
        }
      }
      // a / d: a typed verdict on the active block, then on to the next block
      // so a long plan reads as one pass. z takes the last verdict back.
      const native = e.nativeEvent;
      const verdict: ReviewVerdict | null = matchesAction(native, "review.approveBlock") ? "approve"
        : matchesAction(native, "review.cutBlock") ? "cut" : null;
      if (verdict) {
        e.preventDefault();
        setBlockVerdict(conversationId, messageId, cur, blockText(cur), verdict);
        stepReviewBlock(messageId, 1);
        return;
      }
      if (matchesAction(native, "review.undoVerdict")) {
        const undone = undoLastVerdict(conversationId);
        if (undone) {
          e.preventDefault();
          useInboxStore.getState().setReviewTarget(undone.messageId, undone.blockIndex);
        }
        return;
      }
      // ↑/↓, j/k and the ⌥J/⌥K chords all walk chunks; the walker crosses into
      // the neighbouring reply at either edge and drops back into the composer
      // past the last chunk (lib/reviewNav).
      const chord = altChordDirection(e.nativeEvent);
      const dir = chord === "up" || chord === "down" ? chord
        : key === "ArrowDown" || key === "j" ? "down"
        : key === "ArrowUp" || key === "k" ? "up"
        : null;
      if (dir) {
        e.preventDefault();
        stepReviewBlock(messageId, dir === "down" ? 1 : -1);
      } else if (key === "c" || key === "Enter" || key === "n" || key === "e") {
        // Quote the active block and write its note: quoting opens the editor
        // (createReviewComment); on an already-quoted block just reopen it.
        e.preventDefault();
        if (blockComments.length) useInboxStore.getState().setReviewEditingId(blockComments[0].id);
        else startComment(cur);
      } else if (key === "x" || key === "Delete" || key === "Backspace") {
        if (blockComments.length) {
          e.preventDefault();
          useInboxStore.getState().removeReviewComment(conversationId, blockComments[blockComments.length - 1].id);
        }
      } else if (key === "Escape") {
        e.preventDefault();
        exitReviewMode();
      }
    },
    [isReviewTarget, myComments, conversationId, messageId, startComment, blockText],
  );

  // keep active block in view + hold focus so single-letter keys are captured here
  useWatchEffect(() => {
    if (!isReviewTarget || editingId) return;
    const block = getQuoteUnits(contentRef.current)[activeBlock];
    if (block) {
      if (scrollToBlock) scrollToBlock(block, "nearest");
      else block.scrollIntoView({ block: "nearest" });
    }
    if (containerRef.current && !containerRef.current.contains(document.activeElement)) {
      containerRef.current.focus({ preventScroll: true } as any);
    }
  }, [isReviewTarget, activeBlock, editingId, scrollToBlock]);

  const focusRegion = useCallback(() => containerRef.current?.focus({ preventScroll: true } as any), []);

  // Walk between YOUR quote cards while writing notes (⌘↑ / ⌘↓ in the editor):
  // open the neighbour's note, or close and hand focus back to the region when
  // you step past either end. The editor saves before calling this.
  const stepEditor = useCallback(
    (from: number, delta: number) => {
      const next = sortedComments[from + delta];
      const s = useInboxStore.getState();
      if (!next) {
        s.setReviewEditingId(null);
        focusRegion();
        return;
      }
      s.setReviewEditingId(next.id);
      s.setReviewActiveBlock(next.blockIndex);
    },
    [sortedComments, focusRegion],
  );

  // Highlight the block a card refers to: the peeked (hovered) card wins, else
  // the keyboard-active block. Replaces the in-card quote as the "what does this
  // comment point at" cue. An unquoted keyboard-lit block also shows its quote
  // key on the gutter handle (a quoted one already shows N / ⌫ on its chip).
  const hiBlock = peekBlock != null ? peekBlock : flashBlock != null ? flashBlock : isReviewTarget ? activeBlock : -1;
  const keyLitBlock =
    peekBlock == null && isReviewTarget && hiBlock >= 0 && !myComments.some((c) => c.blockIndex === hiBlock) ? hiBlock : null;

  return (
    <div
      ref={containerRef}
      data-review-message={messageId}
      className={
        "cc-msg-review" +
        (engaged ? (railInMargin ? " cc-rail-margin" : " cc-rail-inline") : "") +
        (rightActive && rightMode === "column" ? " cc-rright-host-inline" : "")
      }
      style={{
        ...(engaged && railInMargin ? { "--cc-rail-w": railPx + "px" } : {}),
        ...(rightActive && rightMode !== "below" ? { "--cc-rright-w": rightW + "px" } : {}),
        ...(rightActive && rightMode === "margin" && rightReserveH ? { minHeight: rightReserveH } : {}),
      } as React.CSSProperties}
      data-review-region={isReviewTarget ? "active" : undefined}
      tabIndex={isReviewTarget ? -1 : undefined}
      onKeyDown={isReviewTarget ? handleKeyDown : undefined}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
    >
      {hiBlock >= 0 && rects[hiBlock] && (
        <div className={hiBlock === flashBlock && peekBlock == null ? "cc-active-overlay cc-flash" : "cc-active-overlay"} style={{ top: rects[hiBlock].top, height: rects[hiBlock].height }} />
      )}

      <div ref={contentRef} className="cc-content">
        {renderBlock(content)}
      </div>

      {/* Modeless single verb: hover any block → one Quote handle in the LEFT
          gutter (separated from the meta actions in the top-right corner). Click
          quotes the block into your reply and opens its note focused; leave the
          note blank for a bare quote. The keyboard-lit block gets the same handle
          carrying its key, so mouse and keyboard name the verb in one place. */}
      {editingId === null &&
        [...new Set([hoverIndex, keyLitBlock])].map((i) => i !== null && (
          <button
            key={i}
            type="button"
            data-cc-gutter
            className={i === keyLitBlock ? "cc-block-quote cc-block-quote-key" : "cc-block-quote"}
            // Prefer the live measured offset (re-measured on reflow) over the
            // mousemove snapshot, so the handle stays pinned to its block's top
            // even if content above shifts after the cursor stops. hoverTop is the
            // first-frame fallback before rects has measured.
            style={{ top: rects[i]?.top ?? hoverTop }}
            title="Quote into your reply"
            aria-label="Quote this block into your reply"
            onMouseEnter={cancelClear}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => startComment(i)}
          >
            {i === keyLitBlock && <KeyCap size="xs">C</KeyCap>}
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M9.6 6C7 7.5 5.2 9.9 5.2 13.1c0 2.4 1.5 4 3.5 4 1.8 0 3.1-1.3 3.1-3 0-1.6-1.1-2.8-2.7-2.8-.3 0-.6 0-.7.1.3-1.6 1.6-3.2 3-4.1L9.6 6zm8 0c-2.6 1.5-4.4 3.9-4.4 7.1 0 2.4 1.5 4 3.5 4 1.8 0 3.1-1.3 3.1-3 0-1.6-1.1-2.8-2.7-2.8-.3 0-.6 0-.7.1.3-1.6 1.6-3.2 3-4.1L17.6 6z" />
            </svg>
          </button>
        ))}

      {/* Mirror of the quote handle on the RIGHT gutter: the block's actions.
          The handle opens a strip to its left in the message toolbar's look:
          comment for your team (when comment tools are on), link to this
          paragraph, copy it, send it to chat. The open menu stays on its block
          while the pointer moves on. The first block has no handle: the
          message toolbar already sits over it with the message-wide actions. */}
      {editingId === null && (menuBlock ?? hoverIndex ?? 0) > 0 && (() => {
        const i = (menuBlock ?? hoverIndex)!;
        const top = rects[i]?.top ?? hoverTop;
        const open = menuBlock === i;
        return (
          <div data-cc-block-actions onMouseEnter={cancelClear}>
            <button
              type="button"
              data-cc-gutter
              className="cc-block-comment"
              style={{ top }}
              title="Paragraph actions"
              aria-label="Actions for this paragraph"
              aria-expanded={open}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setMenuBlock(open ? null : i)}
            >
              <ChevronLeft className="cc-block-comment-chevron w-3.5 h-3.5" aria-hidden="true" />
            </button>
            {/* Mounted while the handle is up, so it slides out of the handle
                and back into it rather than popping. */}
            <div className={`cc-block-menu ${TOOLBAR_SHELL}`} role="menu" data-open={open} inert={!open} style={{ top }}>
                {commentsEnabled && (
                  <button type="button" role="menuitem" className={TOOLBAR_BTN} title="Comment for your team" aria-label="Comment for your team" onClick={() => runBlockAction(i, "comment")}>
                    <MessageCircle className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
                {linkable && (
                  <button type="button" role="menuitem" className={TOOLBAR_BTN} title="Copy link to paragraph" aria-label="Copy link to paragraph" onClick={() => runBlockAction(i, "link")}>
                    <Link2 className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
                <button type="button" role="menuitem" className={TOOLBAR_BTN} title="Copy paragraph" aria-label="Copy paragraph" onClick={() => runBlockAction(i, "copy")}>
                  <Copy className="w-4 h-4" aria-hidden="true" />
                </button>
                {linkable && chatOn && (
                  <button type="button" role="menuitem" className={TOOLBAR_BTN} title="Send to chat" aria-label="Send paragraph to chat" onClick={() => runBlockAction(i, "chat")}>
                    <Forward className="w-4 h-4" aria-hidden="true" />
                  </button>
                )}
            </div>
          </div>
        );
      })()}

      {engaged && (
        <div
          ref={railRef}
          className="cc-rail"
          // Cards are absolutely stacked, so the inline column has
          // no height of its own: on a message shorter than its quote stack (one
          // line with an open note) they'd paint over the rows below. Reserve the
          // stack's height so the row grows to hold it. Margin mode floats beside
          // the transcript and needs no reservation.
          style={railInMargin ? undefined : { minHeight: railBottom }}
        >
          {railCards.map((c) => (
            <div
              key={c.id}
              ref={(el) => {
                if (el) cardRefs.current.set(c.id, el);
                else cardRefs.current.delete(c.id);
              }}
              className="cc-rail-item"
              data-review-comment={c.id}
              style={{ top: stackTops[c.id] ?? rects[drawnBlock(c)]?.top ?? 0 }}
            >
              {c.sent ? (
                <SentQuoteChip
                  comment={c}
                  author={author}
                  sent={c.sent}
                  placement={placements.get(c.id)}
                  onPeek={() => setPeekBlock(drawnBlock(c))}
                  onPeekEnd={() => setPeekBlock(null)}
                />
              ) : c.id === editingId ? (
                <CommentEditor
                  conversationId={conversationId}
                  comment={c}
                  author={author}
                  onDone={focusRegion}
                  onStep={sortedComments.length > 1 ? (delta) => stepEditor(sortedComments.indexOf(c), delta) : undefined}
                />
              ) : (
                <CommentChip
                  comment={c}
                  author={author}
                  placement={placements.get(c.id)}
                  active={isReviewTarget && activeBlock === c.blockIndex}
                  onEdit={() => useInboxStore.getState().setReviewEditingId(c.id)}
                  onRemove={() => { setPeekBlock(null); useInboxStore.getState().removeReviewComment(conversationId, c.id); }}
                  onPeek={() => setPeekBlock(drawnBlock(c))}
                  onPeekEnd={() => setPeekBlock(null)}
                />
              )}
            </div>
          ))}

        </div>
      )}

      {/* Teammate comments for this message, mirrored to the RIGHT of the text:
          floating in the margin when it fits, else a shrink-the-text column. */}
      {rightActive && (
        <Suspense fallback={null}>
          <RightCommentRail conversationId={conversationId} messageId={messageId} mode={rightMode} />
        </Suspense>
      )}
    </div>
  );
}

function CommentAvatar({ author }: { author: any }) {
  const name: string = author?.name || author?.email?.split("@")[0] || "You";
  const src: string | undefined = author?.avatar_url || author?.image || undefined;
  return (
    <AvatarImg
      className="cc-comment-avatar"
      src={src}
      alt={name}
      title={name}
      fallback={
        <span className="cc-comment-avatar cc-comment-avatar-fallback" title={name}>
          {name.slice(0, 1).toUpperCase()}
        </span>
      }
    />
  );
}

const CommentChip = memo(function CommentChip({
  comment,
  author,
  placement,
  active,
  onEdit,
  onRemove,
  onPeek,
  onPeekEnd,
}: {
  comment: PendingComment;
  author: any;
  placement?: ProsePlacement;
  active: boolean;
  onEdit: () => void;
  onRemove: () => void;
  onPeek: () => void;
  onPeekEnd: () => void;
}) {
  return (
    <div
      className={"cc-comment-chip" + (active ? " cc-comment-chip-active" : "")}
      onClick={onEdit}
      onMouseEnter={onPeek}
      onMouseLeave={onPeekEnd}
    >
      {/* Avatar = authorship of a note. A bare quote (no body) is you pointing at
          the agent's text, not saying something, so it carries no profile pic —
          only a note, or the editor where you're actively writing one, does. */}
      {comment.body ? <CommentAvatar author={author} /> : null}
      <div className="cc-comment-main">
        {comment.verdict && <VerdictLabel verdict={comment.verdict} />}
        <ProsePlacementChip placement={placement} />
        {comment.body ? (
          <div className="cc-comment-body">{comment.body}</div>
        ) : (
          // Committed bare quote (no note): mark it as a quote of the block so it
          // doesn't read as if the quoted text were the note.
          <div className="cc-comment-quote">
            <span className="cc-comment-quote-mark">❝</span>
            {(comment.quote || "").replace(/\s+/g, " ").trim().slice(0, 90)}
          </div>
        )}
        <div className="cc-comment-actions">
          <button type="button" onClick={(e) => { e.stopPropagation(); onEdit(); }} className="cc-comment-btn">
            {comment.body ? "Edit" : "Add note"}
            {active && <KeyCap size="xs">N</KeyCap>}
          </button>
          <button type="button" onClick={(e) => { e.stopPropagation(); onRemove(); }} className="cc-comment-btn cc-comment-btn-danger">
            Remove
            {active && <KeyCap size="xs">⌫</KeyCap>}
          </button>
        </div>
      </div>
    </div>
  );
});

// A quote that went out with a message: its words and verdict as they were
// sent, and where it stands. "Answered" opens the reply that answered it.
const SentQuoteChip = memo(function SentQuoteChip({
  comment,
  author,
  sent,
  placement,
  onPeek,
  onPeekEnd,
}: {
  comment: PendingComment;
  author: any;
  sent: SentState;
  placement?: ProsePlacement;
  onPeek: () => void;
  onPeekEnd: () => void;
}) {
  const answered = !!sent.answeredMessageId;
  const openAnswer = () => {
    if (sent.answeredMessageId && sent.conversationId) {
      useInboxStore.getState().requestNavigate(sent.conversationId, { scrollToMessageId: sent.answeredMessageId });
    }
  };
  return (
    <div className="cc-comment-chip" data-quote-state={answered ? "answered" : "sent"} onMouseEnter={onPeek} onMouseLeave={onPeekEnd}>
      {comment.body ? <CommentAvatar author={author} /> : null}
      <div className="cc-comment-main">
        {answered ? (
          <button type="button" className="cc-quote-state" data-state="answered" onClick={openAnswer} title="Open the reply">Answered</button>
        ) : (
          <span className="cc-quote-state" data-state="sent">Sent</span>
        )}
        {comment.verdict && <VerdictLabel verdict={comment.verdict} />}
        <ProsePlacementChip placement={placement} />
        {comment.body ? (
          <div className="cc-comment-body">{comment.body}</div>
        ) : (
          <div className="cc-comment-quote">
            <span className="cc-comment-quote-mark">❝</span>
            {(comment.quote || "").replace(/\s+/g, " ").trim().slice(0, 90)}
          </div>
        )}
      </div>
    </div>
  );
});

export function CommentEditor({
  conversationId,
  comment,
  author,
  onDone,
  onStep,
}: {
  conversationId: string;
  comment: PendingComment;
  author: any;
  onDone: () => void;
  // Move to the previous/next quote's note. Absent when this is the only quote.
  onStep?: (delta: number) => void;
}) {
  const [value, setValue] = useState(comment.body);
  const ref = useRef<HTMLTextAreaElement>(null);
  // What the note said when the editor opened: Cancel on a saved note puts it
  // back, since typing has already been written through to the store.
  const openedWithRef = useRef(comment.body);

  // A note is a draft: it lands in the store (and IDB) while you type, on the
  // composer's 300ms cadence, so a reload or a navigation mid-sentence keeps
  // it. `latest` lets the unmount flush write what the timer never got to.
  const latestRef = useRef(comment.body);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flush = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    useInboxStore.getState().commitReviewComment(conversationId, comment.id, latestRef.current.trim());
  }, [conversationId, comment.id]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) {
      el.focus();
      const end = el.value.length;
      el.setSelectionRange(end, end);
      el.style.height = "auto";
      el.style.height = el.scrollHeight + "px";
    }
    // Closing the tab or backgrounding it (where Chrome throttles timers) must
    // not strand the last keystrokes inside the debounce window.
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", flush);
      flush();
    };
  }, [flush]);

  // Only close if this card still owns the editor. Stepping to the next note
  // hands ownership over while this textarea is still mounted; a late blur must
  // not then shut the editor that just opened.
  // `refocus`: hand focus back to the region only on an explicit close (Esc,
  // Enter, the footer buttons). A blur-driven close means focus already went where
  // the user pointed it — the composer via ⌃M, another card — and yanking it
  // back would undo that gesture.
  const close = useCallback((refocus: boolean) => {
    const s = useInboxStore.getState();
    if (s.reviewEditingId !== comment.id) return;
    s.setReviewEditingId(null);
    if (refocus) onDone();
  }, [comment.id, onDone]);

  // The quote is committed on first click, so the note editor only edits the
  // optional note: Save stores it (empty keeps it a bare quote), Cancel just
  // closes and leaves the quote untouched. Removing is the chip's explicit Remove.
  const save = useCallback((refocus: boolean) => {
    flush();
    close(refocus);
  }, [flush, close]);

  const cancel = useCallback((refocus: boolean) => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    latestRef.current = openedWithRef.current;
    useInboxStore.getState().commitReviewComment(conversationId, comment.id, openedWithRef.current);
    close(refocus);
  }, [conversationId, comment.id, close]);

  // Save what's typed, then open the neighbour's editor.
  const step = useCallback(
    (delta: number) => {
      flush();
      onStep?.(delta);
    },
    [flush, onStep],
  );

  // Plain ↑/↓ move between notes, but only once the caret has nowhere left to go
  // inside this one: on the first line ↑ steps back, on the last line ↓ steps
  // forward, and in between the arrows edit text as usual. That is how a list of
  // fields behaves everywhere else, and it is what "I can't go up and down while
  // typing a note" was asking for. A selection always belongs to the textarea.
  const arrowLeavesNote = useCallback((el: HTMLTextAreaElement, up: boolean) => {
    if (el.selectionStart !== el.selectionEnd) return false;
    const at = el.selectionStart;
    return up ? el.value.lastIndexOf("\n", at - 1) === -1 : el.value.indexOf("\n", at) === -1;
  }, []);

  return (
    <div className="cc-comment-editor">
      <CommentAvatar author={author} />
      <div className="cc-comment-main">
        <textarea
          ref={ref}
          value={value}
          placeholder="Add a note… (optional)"
          className="cc-comment-textarea"
          onChange={(e) => {
            setValue(e.target.value);
            latestRef.current = e.target.value;
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(flush, 300);
            e.target.style.height = "auto";
            e.target.style.height = e.target.scrollHeight + "px";
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            // Enter saves like every other composer; Shift+Enter breaks the line.
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              save(true);
            } else if (onStep && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
              const up = e.key === "ArrowUp";
              // ⌘ jumps out of the note from anywhere; a bare arrow only once the
              // caret is against that edge, so it still edits multi-line notes.
              if (e.metaKey || e.ctrlKey || arrowLeavesNote(e.currentTarget, up)) {
                e.preventDefault();
                step(up ? -1 : 1);
              }
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancel(true);
            }
          }}
          onBlur={() => save(false)}
        />
        <div className="cc-comment-editor-footer">
          {/* Closing keeps the quote either way. On a fresh quote, "None" means no
              note (not "cancel the quote"). On a saved note it discards the edit. */}
          <button type="button" className="cc-comment-btn" onMouseDown={(e) => e.preventDefault()} onClick={() => cancel(true)}>
            {comment.body ? "Cancel" : "None"}
            <KeyCap size="xs">Esc</KeyCap>
          </button>
          <button type="button" className="cc-comment-btn cc-comment-btn-primary" onMouseDown={(e) => e.preventDefault()} onClick={() => save(true)}>
            Save
            <KeyCap size="xs">↵</KeyCap>
          </button>
        </div>
      </div>
    </div>
  );
}

export const MessageReview = memo(MessageReviewImpl);
