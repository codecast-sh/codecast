import { createContext, useCallback, useContext } from "react";
import { toast } from "sonner";
import { getActiveLocale, tActive, type AppLocale } from "@codecast/shared/i18n";
import { useLocale } from "../hooks/useI18n";
import { copyToClipboard, shareOrigin } from "./utils";
import { openForwardToChat } from "./forwardToChat";
import { messageReference } from "./pastedReference";
import { isOnThreadRoute, openSessionAtMessage } from "./openSessionAtMessage";
import { navigateHere } from "./openIntent";
import { formatMessageHash } from "./messageHash";
import { getShareTokenScope } from "./shareTokenScope";
import { useInboxStore } from "../store/inboxStore";
import type { ToolCall, ToolResult } from "../components/conversation/types";
import { cacheLocalDateFormat, cacheLocaleDateFormat } from "./localDateCache";
import { ansiSpans } from "./ansi";

/** The token a copied link must present to open for anyone (issue #27: a bare
 *  conversation id grants nothing). A guest who arrived with a token passes it
 *  on; the owner adds it once link access is "Anyone", the same rule the share
 *  popover uses for the page link. */
function linkShareToken(conversationId: string): string | undefined {
  const presented = getShareTokenScope(conversationId);
  if (presented) return presented;
  const row = useInboxStore.getState().conversations[conversationId] as { share_token?: string | null; is_own?: boolean } | undefined;
  return row?.share_token && row.is_own !== false ? row.share_token : undefined;
}

export function messageLink(conversationId: string | undefined, messageId: string, block?: number) {
  const token = conversationId ? linkShareToken(conversationId) : undefined;
  const query = token ? `?share=${encodeURIComponent(token)}` : "";
  return `${shareOrigin()}/conversation/${conversationId}${query}${formatMessageHash(messageId, block)}`;
}

export function copyMessageLink(conversationId: string | undefined, messageId: string) {
  const url = messageLink(conversationId, messageId);
  setTimeout(() => { copyToClipboard(url).then(() => toast.success(tActive("Link copied!"))).catch(() => toast.error(tActive("Failed to copy link"))); });
}

export function forwardMessageToChat(conversationId: string | undefined, messageId: string) {
  openForwardToChat({ url: messageLink(conversationId, messageId), label: "message" });
}

/** Point another session at this message without the clipboard (ct-112374):
 *  pick the session in the palette, and it opens with its composer focused and
 *  the message's short reference (lib/pastedReference) under any draft there. */
export function referenceMessageInSession(conversationId: string | undefined, messageId: string) {
  if (!conversationId) return;
  const ref = messageReference(conversationId, messageId);
  useInboxStore.getState().openPalette({
    pick: {
      title: tActive("Reference this message in…"),
      kinds: ["session"],
      onPick: (target) => {
        if (target.kind !== "session") return;
        useInboxStore.getState().setComposerPrefill({ convId: target.id, fill: "", add: ref });
        if (isOnThreadRoute()) openSessionAtMessage(target.id);
        else navigateHere(`/conversation/${target.id}`);
      },
    },
  });
}

/** Ensure a value is a string before rendering as a React child.
 *  Guards against intermittent race conditions where content fields
 *  are briefly non-string during store hydration or subscription updates. */
export function safeString(value: any): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function formatMessagePartsForCopy(
  content: string | undefined,
  toolCalls: ToolCall[] | undefined,
  toolResults: ToolResult[] | undefined,
): string {
  const parts: string[] = [];
  if (content?.trim()) {
    parts.push(content);
  }
  if (toolCalls?.length) {
    for (const tc of toolCalls) {
      let input = tc.input;
      try { input = JSON.stringify(JSON.parse(tc.input), null, 2); } catch {}
      parts.push(`[Tool: ${tc.name}]\n${input}`);
    }
  }
  if (toolResults?.length) {
    for (const tr of toolResults) {
      const errPrefix = tr.is_error ? " (error)" : "";
      parts.push(`[Result${errPrefix}]\n${tr.content}`);
    }
  }
  return parts.join("\n\n");
}

const formatTimestamp = cacheLocalDateFormat((date, locale) => date.toLocaleTimeString(locale === "zh-CN" ? "zh-CN" : [], {
  hour: "2-digit",
  minute: "2-digit",
}));

const formatCalendarDateFor = cacheLocaleDateFormat((date, locale) => date.toLocaleDateString(locale === "zh-CN" ? "zh-CN" : [], { month: "short", day: "numeric" }));

/** How long from `startTs` to `endTs` (now, unless the session's span ended: a mirrored cloud task's last message). */
export function formatDuration(startTs: number, endTs = Date.now(), locale: AppLocale = getActiveLocale()): string {
  const diff = endTs - startTs;
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '';
  if (locale === "zh-CN") {
    if (minutes < 60) return `${minutes}分钟`;
    const hours = Math.floor(minutes / 60);
    const remainMin = minutes % 60;
    if (hours < 24) return remainMin ? `${hours}小时 ${remainMin}分钟` : `${hours}小时`;
    const days = Math.floor(hours / 24);
    return `${days}天 ${hours % 24}小时`;
  }
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remainMin = minutes % 60;
  if (hours < 24) return remainMin ? `${hours}h ${remainMin}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

export { stripAnsiCodes } from "./ansi";

export function renderAnsi(text: string): React.ReactNode {
  const spans = ansiSpans(text);
  if (spans.length === 0) return text;
  return spans.map((sp, i) => sp.color || sp.bold
    ? <span key={i} style={{ color: sp.color, fontWeight: sp.bold ? 700 : undefined }}>{sp.text}</span>
    : sp.text);
}

/**
 * The instant relative times are measured from: the wall clock, unless a
 * surface that renders a film of fixtures (the marketing hero) fixes it to the
 * moment its fixtures are stamped against, so a frame's "2m ago" depends on
 * its fixtures alone, never on how long the page has been open.
 */
export const RelativeTimeNow = createContext<number | null>(null);

/**
 * `formatRelativeTime` measured from the surface's instant (RelativeTimeNow),
 * for a component's render.
 *
 * The instant is read here, once per render, and the callback is made from
 * it, so on the wall clock each render gets a new callback. That is the
 * point: React Compiler caches `relativeTime(ts)` in a caller on the callback
 * and `ts`. A callback that stayed the same and read Date.now() when called
 * left a compiled row showing "just now" through every later render.
 */
// `locale` is a dependency on purpose: the callback is rebuilt when the
// language changes, and it calls the pure `formatRelativeTimeFor` helper that
// never touches module-level activeLocale, so React Compiler sees every read.
export function useRelativeTime(): (ts: number) => string {
  const now = useStampNow();
  const locale = useLocale();
  return useCallback((ts: number) => formatRelativeTimeFor(ts, now, locale), [now, locale]);
}

/** The instant a surface's times are measured from: the sandbox's (RelativeTimeNow) under a film, the wall clock elsewhere. Pass it as the `now` of any age or day formatter a view calls. */
export function useStampNow(): number {
  return useContext(RelativeTimeNow) ?? Date.now();
}

export function formatRelativeTimeFor(ts: number, now: number, locale: AppLocale): string {
  const diff = now - ts;
  const seconds = Math.floor(diff / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (locale === "zh-CN") {
    if (seconds < 60) return "刚刚";
    if (minutes < 60) return `${minutes}分钟前`;
    if (hours < 24) return `${hours}小时前`;
    if (days < 7) return `${days}天前`;
    return formatCalendarDateFor(ts, locale);
  }
  if (seconds < 60) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return formatCalendarDateFor(ts, locale);
}

export function formatRelativeTime(ts: number, now = Date.now(), locale: AppLocale = getActiveLocale()): string {
  return formatRelativeTimeFor(ts, now, locale);
}

export const formatFullTimestamp = cacheLocalDateFormat((date, locale) => date.toLocaleString(locale === "zh-CN" ? "zh-CN" : [], {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
}));
