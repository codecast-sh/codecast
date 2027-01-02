import { createContext, useContext, useState, useCallback, useRef, useMemo } from "react";
import { Download, Link2, LocateFixed, MessageSquarePlus, PanelRight, X } from "lucide-react";
import { toast } from "sonner";
import { useEventListener } from "../hooks/useEventListener";
import { createPortal } from "react-dom";
import { copyToClipboard } from "../lib/utils";
import { useShallow } from "zustand/react/shallow";
import { useInboxStore } from "../store/inboxStore";
import { addImagePin, composerPictureIndex, type ComposerPicture } from "../lib/reviewActions";
import { pinNumbers, type PendingComment } from "../lib/quoteFormat";
import { messageImageNotes } from "../lib/imageNotes";
import { PictureImg } from "./ClosedPicture";
import { useClosedPicture } from "../hooks/useClosedPicture";
import { closedPictureOf } from "../lib/closedPictures";
import { imageFileName, saveFromUrl } from "../lib/saveFile";
import { useT } from "../hooks/useI18n";
import { tActive } from "@codecast/shared/i18n";
import { MarkerNotes } from "./MarkerNotes";
import { KeyCap } from "./KeyboardShortcutsHelp";
import { CommentEditor } from "./MessageReview";
import { useCurrentUser } from "../hooks/useCurrentUser";

import { useWatchEffect } from "../hooks/useWatchEffect";
import { usePanZoom } from "../hooks/usePanZoom";
import { usePageInfoRow } from "../hooks/usePageInfo";
import { galleryItemKey, isGalleryPage, type GalleryImage, type GalleryItem } from "../lib/galleryItems";
import { pageThumbUrl } from "../lib/publishedPageUrls";
import { PageFavicon, PublishedPageEmbed } from "./PublishedPageEmbed";
import { dockSessionPage } from "../hooks/useSessionCanvas";
import { canOpenBeside } from "../lib/stage";
import { hasStoredAuthToken } from "../lib/localAuth";

export type { GalleryImage, GalleryItem } from "../lib/galleryItems";

type ImageGalleryContextType = {
  register: (image: GalleryImage) => void;
  open: (src: string) => void;
  // Open over an explicit list (the header's full-session gallery, images and
  // published pages). register() only sees images that have MOUNTED — the
  // virtualized feed never mounts most of them — so a whole-session open must
  // carry its own list. Cleared on close.
  openList: (items: GalleryItem[], index: number) => void;
  // The conversation whose quote batch notes pinned in this transcript join,
  // when the viewer can reply here. Framed pages read it to take notes too.
  quoteTo?: string;
  // The conversation this transcript shows, for whatever needs to name it (a file saved from it is logged against it).
  conversationId?: string;
};

const ImageGalleryContext = createContext<ImageGalleryContextType | null>(null);

export function useImageGallery() {
  return useContext(ImageGalleryContext);
}

// The message a mounted image belongs to. The transcript row wraps each message
// in this scope once, so every image renderer under it (attachments, tool
// screenshots, markdown images, condensed thumbs) registers with the right id
// without threading a prop through every block in between.
const GalleryMessageContext = createContext<string | undefined>(undefined);

export function GalleryMessageScope({ messageId, children }: { messageId: string | undefined; children: React.ReactNode }) {
  return <GalleryMessageContext.Provider value={messageId}>{children}</GalleryMessageContext.Provider>;
}

export function useGalleryMessageId() {
  return useContext(GalleryMessageContext);
}

// One square hit box per control, icon centred: a bare <a> or an inline icon
// paints the glyph at the top left of a taller line box, so the hover target
// and the visible icon disagree.
const ACTION_CLASS = "inline-flex h-10 w-10 items-center justify-center rounded text-white/35 hover:text-white transition-colors";

// Saves the picture on screen. A closed picture's address opens nothing by
// itself, so it is saved from the copy this reader's sign-in fetched, and has
// no button until there is one.
function DownloadImageButton({ src, href }: { src: string; href?: string }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const closedToken = closedPictureOf(src);
  const { picture } = useClosedPicture(closedToken);
  const from = closedToken ? (picture.state === "ready" ? picture.url : null) : src;
  if (!from) return null;
  const save = async () => {
    setSaving(true);
    const result = await saveFromUrl(from, (blob) => imageFileName(href ?? src, blob.type));
    setSaving(false);
    if (result === "failed") toast.error(tActive("Couldn't download. Try again"));
  };
  return (
    <button onClick={save} disabled={saving} className={`${ACTION_CLASS} disabled:opacity-50`} title={t("Download")} aria-label={t("Download")}>
      <Download className="w-4 h-4" strokeWidth={2} />
    </button>
  );
}

// Minimal standalone viewer for one image outside any provider (inbox row
// thumbnails): same dark overlay as the gallery, click or Esc to close.
export function ImageLightbox({ src, onClose }: { src: string; onClose: () => void }) {
  const zoom = usePanZoom(src);
  useEventListener("keydown", useCallback((e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(); }
    else if (e.key === "0") { e.preventDefault(); e.stopPropagation(); zoom.reset(); }
  }, [onClose, zoom.reset]), document);
  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Image preview"
      ref={zoom.surfaceRef}
      className="fixed inset-0 z-[10001] flex items-center justify-center overflow-hidden"
      style={{ backgroundColor: "rgba(0,0,0,0.92)" }}
      onClick={e => { e.stopPropagation(); onClose(); }}
    >
      <div className="absolute top-4 right-4 flex items-center gap-0.5 z-10" onClick={e => e.stopPropagation()}>
        <DownloadImageButton key={src} src={src} />
        <button
          onClick={onClose}
          className={`${ACTION_CLASS} text-white/50`}
          title="Close (Esc)"
        >
          <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>
      <PictureImg
        src={src}
        alt="Image preview"
        className="max-w-[90vw] max-h-[90vh] object-contain rounded"
        onClick={e => e.stopPropagation()}
        {...zoom.imageProps}
      />
      <ZoomBadge scale={zoom.scale} />
    </div>,
    document.body
  );
}

// Zoom level while zoomed in, with the way back. Hidden at 100%: the gesture
// is discoverable from the trackpad, and an idle viewer stays quiet.
function ZoomBadge({ scale }: { scale: number }) {
  if (scale <= 1) return null;
  return (
    <div className="pointer-events-none absolute bottom-16 left-1/2 -translate-x-1/2 z-10 flex items-center gap-1.5 rounded bg-black/70 px-2 py-1 text-meta font-mono tabular-nums text-white/60">
      {Math.round(scale * 100)}%
      <span className="text-white/30">·</span>
      <KeyCap size="xs">0</KeyCap> reset
    </div>
  );
}

// Mount-registered images, tagged with the conversation they were registered
// under. The provider outlives a conversation switch (the inbox keeps one
// ConversationView and swaps its data), so an untagged registry accumulated
// every session ever viewed and an inline click browsed all of them.
type Registry = { conversationId: string | undefined; bySrc: Map<string, GalleryImage>; order: GalleryImage[] };
const emptyRegistry = (conversationId: string | undefined): Registry => ({ conversationId, bySrc: new Map(), order: [] });

export function ImageGalleryProvider({ conversationId, onJumpToMessage, quotable = false, children }: {
  // Scopes the mount registry to one conversation.
  conversationId?: string;
  // The viewer can reply here: clicking a point of an image pins a note there,
  // into the conversation's quote batch, the same one paragraph quotes build up.
  quotable?: boolean;
  // Scroll the transcript to a message (the host's own path, which can expand
  // a collapsed group and highlight the row). Called after the lightbox closes.
  onJumpToMessage?: (messageId: string) => void;
  children: React.ReactNode;
}) {
  const [images, setImages] = useState<GalleryImage[]>([]);
  const [overrideList, setOverrideList] = useState<GalleryItem[] | null>(null);
  const [currentIndex, setCurrentIndex] = useState(-1);
  const isOpen = currentIndex >= 0;
  const registry = useRef<Registry>(emptyRegistry(conversationId));
  // Read by register() from child effects, which run before this component's
  // own effects: assigning during render is what makes the first registration
  // after a switch land in the new conversation's registry, not the old one.
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;

  // The list the open lightbox navigates: an explicit session list wins over
  // the mount-registered order. Registered images from another conversation
  // (state not yet refreshed after a switch) are never shown.
  const registered = registry.current.conversationId === conversationId ? images : [];
  const list: GalleryItem[] = overrideList ?? registered;
  const listRef = useRef(list);
  listRef.current = list;

  const register = useCallback((image: GalleryImage) => {
    if (registry.current.conversationId !== conversationIdRef.current) {
      registry.current = emptyRegistry(conversationIdRef.current);
    }
    const r = registry.current;
    const existing = r.bySrc.get(image.src);
    if (!existing) {
      r.bySrc.set(image.src, image);
      r.order.push(image);
    } else if ((image.href && !existing.href) || (image.messageId && !existing.messageId) || (image.storageId && !existing.storageId)) {
      // A later registrar knows more (e.g. the storage URL resolved): fold it in.
      const merged = { ...existing, ...image };
      r.bySrc.set(image.src, merged);
      r.order[r.order.indexOf(existing)] = merged;
    } else {
      return;
    }
    setImages([...r.order]);
  }, []);

  const open = useCallback((src: string) => {
    const idx = registry.current.order.findIndex((i) => i.src === src);
    if (idx >= 0) setCurrentIndex(idx);
  }, []);

  const openList = useCallback((list: GalleryItem[], index: number) => {
    if (list.length === 0) return;
    setOverrideList(list);
    setCurrentIndex(Math.max(0, Math.min(index, list.length - 1)));
  }, []);

  const close = useCallback(() => {
    setCurrentIndex(-1);
    setOverrideList(null);
    // A pin's note editor lives in the lightbox; don't leave it "open" behind.
    const s = useInboxStore.getState();
    if (conversationIdRef.current && s.reviewComments[conversationIdRef.current]?.some((c) => c.id === s.reviewEditingId && c.image)) {
      s.setReviewEditingId(null);
    }
  }, []);

  // A lightbox open over one conversation must not survive a switch to another.
  useWatchEffect(() => close(), [conversationId, close]);

  const goNext = useCallback(() => {
    setCurrentIndex(i => (i < listRef.current.length - 1 ? i + 1 : i));
  }, []);

  const goPrev = useCallback(() => {
    setCurrentIndex(i => (i > 0 ? i - 1 : i));
  }, []);

  // Notes pinned to points of the gallery's images, from the quote batch. A
  // signature of the pin fields keeps the lightbox from re-rendering on every
  // unrelated batch write.
  const canPin = quotable && !!conversationId;
  const pinsSig = useInboxStore((s) => {
    if (!canPin) return "";
    return JSON.stringify((s.reviewComments[conversationId!] ?? []).filter((c) => c.image?.point).map((c) => [c.id, c.image!.src, c.image!.point, c.body]));
  });
  const { pinsBySrc, pinNumber } = useMemo(() => {
    const by = new Map<string, PendingComment[]>();
    if (!pinsSig) return { pinsBySrc: by, pinNumber: new Map<string, number>() };
    const comments = useInboxStore.getState().reviewComments[conversationId!] ?? [];
    for (const c of comments) {
      if (!c.image?.point) continue;
      by.set(c.image.src, [...(by.get(c.image.src) ?? []), c]);
    }
    return { pinsBySrc: by, pinNumber: pinNumbers(comments) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinsSig]);
  const pinCount = useMemo(() => [...pinsBySrc.values()].reduce((n, l) => n + l.length, 0), [pinsBySrc]);
  const editingId = useInboxStore((s) => s.reviewEditingId);
  const { user: author } = useCurrentUser();
  const shown = isOpen ? listRef.current[currentIndex] : undefined;
  const zoom = usePanZoom(shown && !isGalleryPage(shown) ? shown.src : null);

  useEventListener("keydown", useCallback((e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === "ArrowRight") { e.preventDefault(); e.stopPropagation(); goNext(); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); e.stopPropagation(); goPrev(); }
    else if (e.key === "0") { e.preventDefault(); e.stopPropagation(); zoom.reset(); }
  }, [close, goNext, goPrev, zoom.reset]), isOpen ? document : null);

  const quoteTo = canPin ? conversationId : undefined;
  // A new context per conversation: every registrant's effect depends on it,
  // so images still mounted across an id change (cached messages painting
  // before the conversation row) register again into the fresh registry.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const ctx = useMemo(() => ({ register, open, openList, quoteTo, conversationId }), [register, open, openList, quoteTo, conversationId]);

  // Keep the active thumb visible as arrow keys / clicks move the selection.
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);
  useWatchEffect(() => {
    if (isOpen) activeThumbRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [isOpen, currentIndex]);

  const currentItem = isOpen ? list[currentIndex] ?? null : null;
  // A page is shown live, with its own verbs and notes; zoom, pins and the
  // image actions below belong to pictures.
  const currentPage = currentItem && isGalleryPage(currentItem) ? currentItem.page : null;
  const current = currentItem && !isGalleryPage(currentItem) ? currentItem : null;
  const currentPins = current ? pinsBySrc.get(current.src) ?? [] : [];
  const currentSrc = current?.src ?? null;
  // The notes the message that sent this picture wrote for its markers: each
  // shows beside its marker on hover; a message sent before points were
  // written lists them under the picture instead.
  const sentIn = useInboxStore((s) => (current?.messageId && conversationId ? s.messages[conversationId]?.find((m) => m._id === current.messageId) : undefined));
  const currentNotes = useMemo(() => messageImageNotes(sentIn, current?.storageId), [sentIn, current?.storageId]);
  const unplacedNotes = currentNotes.filter((n) => !n.point);
  const [natural, setNatural] = useState<{ src: string; width: number; height: number } | null>(null);
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex < list.length - 1;
  const count = list.length;

  const dockedPin = useInboxStore((s) => (conversationId ? s.clientState.ui?.session_canvas?.[conversationId]?.pin ?? null : null));
  const canDock = !!currentPage && !!conversationId && hasStoredAuthToken() && canOpenBeside();

  const copyLink = useCallback((href: string) => {
    copyToClipboard(href).then(() => toast.success("Image link copied")).catch(() => toast.error("Failed to copy link"));
  }, []);
  const jumpToMessage = useCallback((messageId: string) => {
    close();
    onJumpToMessage?.(messageId);
  }, [close, onJumpToMessage]);

  // A click on the picture pins a note at that point.
  const pinAt = useCallback((e: React.MouseEvent<HTMLImageElement>) => {
    if (!canPin || !current) return;
    pinWhereClicked(conversationId!, current, e);
  }, [canPin, current, conversationId]);

  return (
    <ImageGalleryContext.Provider value={ctx}>
      {children}
      {isOpen && currentItem && createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Gallery"
          ref={currentSrc ? zoom.surfaceRef : undefined}
          className="fixed inset-0 z-[10001] flex items-center justify-center overflow-hidden"
          style={{ backgroundColor: "rgba(0,0,0,0.92)" }}
          onClick={close}
        >
          {/* Quiet action cluster: saving the image, its own link and the way
              back to the message that produced it, faint until hovered like the
              arrows, sitting with the close button so the eye has one corner
              to check. Each shows only when it has somewhere to go. */}
          <div className="absolute top-4 right-4 flex items-center gap-0.5 z-10" onClick={e => e.stopPropagation()}>
            {canDock && (
              <button
                onClick={() => { if (dockSessionPage(conversationId!, currentPage!)) close(); }}
                className={`${ACTION_CLASS} ${dockedPin === currentPage ? "!text-sol-cyan" : ""}`}
                title="Keep this page open beside the conversation"
                aria-label="Keep beside the conversation"
                aria-pressed={dockedPin === currentPage}
              >
                <PanelRight className="w-4 h-4" strokeWidth={2} />
              </button>
            )}
            {current && <DownloadImageButton key={current.src} src={current.src} href={current.href} />}
            {current?.href && (
              <button
                onClick={() => copyLink(current.href!)}
                className={ACTION_CLASS}
                title="Copy link to image"
                aria-label="Copy link to image"
              >
                <Link2 className="w-4 h-4" strokeWidth={2} />
              </button>
            )}
            {current?.messageId && onJumpToMessage && (
              <button
                onClick={() => jumpToMessage(current.messageId!)}
                className={ACTION_CLASS}
                title="Locate in the conversation"
                aria-label="Locate in the conversation"
              >
                <LocateFixed className="w-4 h-4" strokeWidth={2} />
              </button>
            )}
            <button
              onClick={close}
              className={`${ACTION_CLASS} text-white/50`}
              title="Close (Esc)"
            >
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>

          {(count > 1 || pinCount > 0) && (
            <div className="absolute top-4 left-1/2 -translate-x-1/2 z-10 flex items-center gap-3 text-white/40 text-xs font-mono tabular-nums">
              {count > 1 && <span>{currentIndex + 1} / {count}</span>}
              {pinCount > 0 && <span className="text-sol-yellow/80">{pinCount} {pinCount === 1 ? "note" : "notes"} on your next message</span>}
            </div>
          )}

          {hasPrev && (
            <button
              onClick={e => { e.stopPropagation(); goPrev(); }}
              className="absolute left-3 top-1/2 -translate-y-1/2 z-10 text-white/20 hover:text-white/70 p-2 transition-colors"
              title="Previous"
            >
              <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
              </svg>
            </button>
          )}

          {hasNext && (
            <button
              onClick={e => { e.stopPropagation(); goNext(); }}
              className="absolute right-3 top-1/2 -translate-y-1/2 z-10 text-white/20 hover:text-white/70 p-2 transition-colors"
              title="Next"
            >
              <svg className="w-8 h-8" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
              </svg>
            </button>
          )}

          {currentPage && (
            <div className="w-[min(1200px,90vw)]" onClick={e => e.stopPropagation()}>
              <PublishedPageEmbed key={currentPage} slug={currentPage} height={pageHeight(count > 1)} />
            </div>
          )}

          {/* Clicking a point of the picture pins a note there. The zoom
              transform sits on the box around the picture so the pins ride
              along with it; each pin undoes the scale to keep its size. */}
          {currentSrc && <div className="relative flex flex-col items-center" onClick={e => e.stopPropagation()}>
            <div className="relative" {...zoom.imageProps}>
              <PictureImg
                src={currentSrc}
                alt="Gallery image"
                draggable={false}
                className={`block max-w-[90vw] object-contain rounded ${count > 1 ? "max-h-[78vh]" : "max-h-[86vh]"} ${
                  canPin && !zoom.zoomed ? "cursor-crosshair" : ""}`}
                onClick={pinAt}
                onLoad={(e) => setNatural({ src: currentSrc, width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })}
              />
              {natural?.src === currentSrc && (
                <MarkerNotes notes={currentNotes} width={natural.width} height={natural.height} contentClassName="!z-[10002]" />
              )}
              {currentPins.map((c) => (
                <ImagePin
                  key={c.id}
                  conversationId={conversationId!}
                  comment={c}
                  number={pinNumber.get(c.id) ?? 0}
                  scale={zoom.scale}
                  editing={editingId === c.id}
                  author={author}
                />
              ))}
            </div>
            {unplacedNotes.length > 0 && !zoom.zoomed && (
              <ol className="mt-2 flex max-w-[90vw] flex-col gap-1 text-xs text-white/80" aria-label="Your notes on this picture">
                {unplacedNotes.map((n) => (
                  <li key={n.number} className="flex items-start gap-1.5">
                    <span className="mt-px flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-sol-yellow px-1 text-meta font-bold leading-none text-black">{n.number}</span>
                    <span className="whitespace-pre-wrap break-words">{n.body}</span>
                  </li>
                ))}
              </ol>
            )}
            {canPin && !zoom.zoomed && (
              <div className="mt-2 flex items-center gap-1.5 text-meta font-mono text-white/35">
                <MessageSquarePlus className="h-3 w-3" strokeWidth={2} />
                click anywhere on the image to pin a note for the agent
              </div>
            )}
          </div>}

          <ZoomBadge scale={zoom.scale} />

          {count > 1 && (
            <div
              className="absolute bottom-3 left-1/2 -translate-x-1/2 z-10 max-w-[92vw] overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
              onClick={e => e.stopPropagation()}
            >
              <div className="flex items-center gap-1.5 px-1.5 py-1.5">
                {list.map((item, i) => isGalleryPage(item) ? (
                  <PageThumb
                    key={galleryItemKey(item)}
                    slug={item.page}
                    active={i === currentIndex}
                    buttonRef={i === currentIndex ? activeThumbRef : undefined}
                    onClick={() => setCurrentIndex(i)}
                  />
                ) : (
                  <button
                    key={item.src}
                    ref={i === currentIndex ? activeThumbRef : undefined}
                    onClick={() => setCurrentIndex(i)}
                    className={`relative shrink-0 rounded-md overflow-hidden transition-all duration-150 ${
                      i === currentIndex
                        ? "ring-1 ring-white/80 opacity-100"
                        : pinsBySrc.has(item.src) ? "ring-1 ring-sol-yellow/70 opacity-80 hover:opacity-100" : "opacity-40 hover:opacity-75"
                    }`}
                    title={pinsBySrc.has(item.src) ? `Image ${i + 1} (${pinsBySrc.get(item.src)!.length} notes)` : `Image ${i + 1}`}
                  >
                    <PictureImg small src={item.src} alt="" className="h-9 w-9 object-cover" draggable={false} />
                    {pinsBySrc.has(item.src) && (
                      <span className="absolute bottom-0 right-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-tl bg-sol-yellow px-0.5 text-meta font-bold leading-none text-black">
                        {pinsBySrc.get(item.src)!.length}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>,
        document.body
      )}
    </ImageGalleryContext.Provider>
  );
}

// Pin a note where a click landed on a picture. The point is measured against
// the picture's on-screen box, which already includes any zoom, and kept as
// fractions so it maps onto the file the agent receives.
function pinWhereClicked(
  conversationId: string,
  picture: GalleryImage | { src: string; storageId?: string; attached: true },
  e: React.MouseEvent<HTMLImageElement>,
) {
  const img = e.currentTarget;
  const rect = img.getBoundingClientRect();
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  // A click while a pin on this picture still has no note moves that pin:
  // the first click missed, it was not a second remark.
  const store = useInboxStore.getState();
  const unwritten = (store.reviewComments[conversationId] ?? [])
    .find((c) => c.id === store.reviewEditingId && c.image?.src === picture.src && !c.body.trim());
  if (unwritten) store.removeReviewComment(conversationId, unwritten.id);
  addImagePin(
    conversationId,
    { ...picture, width: img.naturalWidth || undefined, height: img.naturalHeight || undefined },
    { x: clamp((e.clientX - rect.left) / rect.width), y: clamp((e.clientY - rect.top) / rect.height) },
  );
}

// A picture attached in the composer, opened large: a click pins a note at
// that point, as on a picture in the transcript. The note joins the quote
// batch, and the send names the picture by its [Image N] with the notes drawn
// on it as numbered markers (lib/reviewActions composerMarkers).
export function AttachedImage({ conversationId, picture, className, style, onNoteDone }: {
  conversationId: string;
  picture: ComposerPicture;
  className?: string;
  style?: React.CSSProperties;
  /** A note was saved or cancelled from its keys: the composer takes focus back. */
  onNoteDone?: () => void;
}) {
  const pinsSig = useInboxStore((s) => JSON.stringify((s.reviewComments[conversationId] ?? [])
    .filter((c) => c.image?.point && composerPictureIndex([picture], c.image) === 0)
    .map((c) => [c.id, c.image!.point, c.body])));
  const { pins, numbers } = useMemo(() => {
    const comments = useInboxStore.getState().reviewComments[conversationId] ?? [];
    return {
      pins: comments.filter((c) => c.image?.point && composerPictureIndex([picture], c.image) === 0),
      numbers: pinNumbers(comments),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pinsSig, conversationId]);
  const editingId = useInboxStore((s) => s.reviewEditingId);
  const { user: author } = useCurrentUser();
  // A pin's note editor lives on the opened picture: closing the picture
  // leaves no editor "open" behind.
  const pinIds = useRef<string[]>([]);
  pinIds.current = pins.map((c) => c.id);
  useWatchEffect(() => () => {
    const s = useInboxStore.getState();
    if (s.reviewEditingId && pinIds.current.includes(s.reviewEditingId)) s.setReviewEditingId(null);
  }, [picture.previewUrl]);
  return (
    <div className="relative">
      <img
        src={picture.previewUrl}
        alt="Image preview"
        draggable={false}
        className={`block cursor-crosshair ${className ?? ""}`}
        style={style}
        onClick={(e) => pinWhereClicked(conversationId, { src: picture.previewUrl, storageId: picture.storageId, attached: true }, e)}
      />
      {pins.map((c) => (
        <ImagePin
          key={c.id}
          conversationId={conversationId}
          comment={c}
          number={numbers.get(c.id) ?? 0}
          scale={1}
          editing={editingId === c.id}
          author={author}
          onDone={onNoteDone}
        />
      ))}
    </div>
  );
}

const EMPTY_COMMENTS: PendingComment[] = [];

// The notes pinned on one of the composer's pictures.
function pinsOn(comments: readonly PendingComment[], pictures: readonly ComposerPicture[]): PendingComment[] {
  return comments.filter((c) => c.image?.point && composerPictureIndex(pictures, c.image) >= 0);
}

// How many notes are pinned on a composer picture, in the corner of its
// thumbnail, the way the gallery's strip marks a picture with pins.
export function AttachedImagePinCount({ conversationId, picture }: { conversationId: string; picture: ComposerPicture }) {
  const count = useInboxStore((s) => pinsOn(s.reviewComments[conversationId] ?? EMPTY_COMMENTS, [picture]).length);
  if (!count) return null;
  return (
    <span
      className="absolute bottom-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-tl bg-sol-yellow px-0.5 text-meta font-bold leading-none text-black"
      aria-label={`${count} pinned note${count === 1 ? "" : "s"}`}
    >
      {count}
    </span>
  );
}

// The notes pinned on the composer picture that is open large, listed beside
// the thumbnails. The tray that lists them is hidden then (growing with each
// note, it shrank the picture), and without this nothing in the composer
// showed the notes go with the send. The list stays within the thumbnail
// row's height, so it takes no room from the picture. A click on a note opens
// its editor on the picture. No picture open, no list.
export function AttachedImageNotes({ conversationId, picture }: { conversationId: string; picture: ComposerPicture | undefined }) {
  const comments = useInboxStore(useShallow((s) => (picture ? s.reviewComments[conversationId] ?? EMPTY_COMMENTS : EMPTY_COMMENTS)));
  const pins = picture ? pinsOn(comments, [picture]) : EMPTY_COMMENTS;
  if (!pins.length) return null;
  const numbers = pinNumbers(comments);
  return (
    <ol className="flex max-h-16 min-w-0 flex-1 flex-col gap-0.5 overflow-y-auto" aria-label="Pinned notes">
      {pins.map((c) => (
        <li key={c.id} className="min-w-0">
          <button
            type="button"
            className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 text-left text-meta text-sol-text-secondary hover:bg-sol-bg-alt hover:text-sol-text"
            title={c.body || undefined}
            onClick={(e) => {
              e.stopPropagation();
              useInboxStore.getState().setReviewEditingId(c.id);
            }}
          >
            <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-sol-yellow text-meta font-bold leading-none text-black">
              {numbers.get(c.id) ?? ""}
            </span>
            <span className={`truncate ${c.body ? "" : "italic text-sol-text-dim"}`}>{c.body || "No note yet"}</span>
          </button>
        </li>
      ))}
    </ol>
  );
}

const noop = () => {};

// A page's window in the lightbox: as tall as an image may be, less the page's
// toolbar. Read at mount, like the image's viewport-relative cap.
function pageHeight(withStrip: boolean): number {
  return Math.round(window.innerHeight * (withStrip ? 0.76 : 0.84));
}

// A page in the thumbnail strip: the capture `cast publish` took, else the
// page mark alone, with the mark in the corner so a page reads as a page
// beside the screenshots.
function PageThumb({ slug, active, buttonRef, onClick }: {
  slug: string;
  active: boolean;
  buttonRef?: React.Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  const info = usePageInfoRow(slug);
  const title = info?.title || "Published page";
  return (
    <button
      ref={buttonRef}
      onClick={onClick}
      className={`relative shrink-0 rounded-md overflow-hidden transition-all duration-150 ${
        active ? "ring-1 ring-white/80 opacity-100" : "opacity-40 hover:opacity-75"
      }`}
      title={title}
      aria-label={`Page: ${title}`}
    >
      {info?.thumb && info.version ? (
        <img src={pageThumbUrl(slug, info.version)} alt="" className="h-9 w-14 object-cover object-top bg-white" draggable={false} />
      ) : (
        <span className="flex h-9 w-14 items-center justify-center bg-white/10"><PageFavicon className="h-4 w-4" /></span>
      )}
      <span className="absolute bottom-0.5 right-0.5 rounded-full ring-1 ring-black/50"><PageFavicon className="h-2.5 w-2.5" /></span>
    </button>
  );
}

// One note pinned to a point of the picture: a numbered dot, and the note
// editor beside it while it is being written. Clicking the dot reopens the
// note; the editor's corner button takes the pin away. The editor opens
// toward the middle of the picture so it stays on screen near any edge.
function ImagePin({ conversationId, comment, number, scale, editing, author, onDone = noop }: {
  conversationId: string;
  comment: PendingComment;
  number: number;
  scale: number;
  editing: boolean;
  author: unknown;
  onDone?: () => void;
}) {
  const { x, y } = comment.image!.point!;
  const store = useInboxStore.getState;
  // The label never takes the pointer: over it, it fades so the picture
  // beneath can be read (its box never moves, so the hit test holds steady);
  // over the dot, it shows the whole note. Published pages do the same
  // (artifactPages.ts, __cc_away).
  const labelRef = useRef<HTMLDivElement>(null);
  const stepAside = (e: PointerEvent) => {
    const label = labelRef.current;
    if (!label) return;
    const r = label.getBoundingClientRect();
    const m = 8;
    const over = e.clientX >= r.left - m && e.clientX <= r.right + m && e.clientY >= r.top - m && e.clientY <= r.bottom + m;
    label.toggleAttribute("data-away", over);
  };
  useEventListener("pointermove", stepAside, undefined, { passive: true });
  useEventListener("pointerdown", stepAside, undefined, { passive: true });
  return (
    <div
      className="absolute z-10"
      style={{ left: `${x * 100}%`, top: `${y * 100}%`, transform: `scale(${1 / scale})`, transformOrigin: "0 0" }}
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        className={`peer absolute -left-3 -top-3 flex h-6 w-6 items-center justify-center rounded-full border-2 bg-sol-yellow text-meta font-bold text-black shadow-[0_0_0_2px_rgba(0,0,0,0.45)] transition-transform hover:scale-110 ${
          editing ? "border-white" : "border-black/60"}`}
        title={comment.body || "Pinned note (click to edit)"}
        aria-label={`Note ${number}${comment.body ? `: ${comment.body}` : ""}`}
        onClick={() => store().setReviewEditingId(editing ? null : comment.id)}
      >
        {number}
      </button>
      {!editing && comment.body && (
        <div
          ref={labelRef}
          className="pointer-events-none absolute left-4 -top-2.5 max-w-[16rem] truncate rounded bg-black/75 px-1.5 py-0.5 text-meta text-white/85 transition-opacity duration-150 data-[away]:opacity-[0.08] peer-hover:w-max peer-hover:max-w-[20rem] peer-hover:whitespace-normal peer-hover:bg-black/90 peer-hover:text-white peer-hover:opacity-100"
        >
          {comment.body}
        </div>
      )}
      {editing && (
        <div
          className="absolute w-72 rounded-md border border-sol-border bg-sol-bg p-2 shadow-xl"
          style={{
            ...(x > 0.6 ? { right: "1rem" } : { left: "1rem" }),
            ...(y > 0.6 ? { bottom: "0.5rem" } : { top: "-0.5rem" }),
          }}
        >
          <div className="mb-1 flex items-center justify-between text-meta font-mono text-sol-text-dim">
            <span>Note {number} on this point</span>
            <button
              type="button"
              className="rounded p-0.5 hover:text-sol-red"
              title="Remove this pin"
              aria-label="Remove this pin"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => store().removeReviewComment(conversationId, comment.id)}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
          <CommentEditor conversationId={conversationId} comment={comment} author={author} onDone={onDone} />
        </div>
      )}
    </div>
  );
}
