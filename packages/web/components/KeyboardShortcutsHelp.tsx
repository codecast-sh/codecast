import { cloneElement, isValidElement, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { X, Keyboard } from "lucide-react";
import { formatShortcutParts, formatAcceleratorParts, getShortcutsForAction, getShortcutsByContext } from "../shortcuts";
import type { ShortcutAction } from "../shortcuts";
import { BOARD_SHORTCUT_SECTIONS } from "./boards/boardModel";
import { visibleShortcutSections } from "../shortcuts/visibleSections";
import { useKeyBindingsVersion, useShortcutParts } from "../shortcuts/registry";
import { rebindShortcut } from "../lib/keyboardSettings";
import { SEND_CHORDS } from "../shortcuts/sendChords";
import { EDITOR_PALETTE_COMMANDS, editorPaletteKey } from "../lib/editorPaletteCommands";
import type { ShortcutSection } from "../shortcuts/visibleSections";
import { useTrackedStore } from "../store/inboxStore";
import { useEventListener } from "../hooks/useEventListener";
import { DESKTOP_SHORTCUTS, getDesktopShortcutConfig } from "../lib/desktop";
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from "./ui/tooltip";
import { HoverCardsOff } from "../lib/hoverCardsOff";
import { isTriageBarCompact, toggleTriageBarCompact } from "./triage/graduation";

import { useMountEffect } from "../hooks/useMountEffect";
import { useWatchEffect } from "../hooks/useWatchEffect";
import { KeyCap } from "./KeyCap";
import { useWorkspaceFeature } from "../lib/teamFeatures";

export { KeyCap };

const isEditorAction = (action: string) => action.startsWith("code.");

export function KeyboardShortcutsPanel() {
  const s = useTrackedStore([
    s => s.shortcutsPanelOpen,
    s => s.clientState.ui?.triage_bar_compact,
    s => s.clientState.ui?.inbox_shortcuts_hidden,
    s => s.clientState.ui?.key_bindings,
  ]);
  const triageBarHidden = isTriageBarCompact(s.clientState.ui);
  const everOpened = useRef(false);
  if (s.shortcutsPanelOpen) everOpened.current = true;

  useEventListener("keydown", (e: KeyboardEvent) => {
    if (s.shortcutsPanelOpen && e.key === "Escape") {
      e.stopPropagation();
      s.toggleShortcutsPanel();
    }
  });

  // OS-global desktop shortcuts (Electron only). Live values, not registry
  // constants — the user can rebind or remove them in Settings → Desktop, so
  // refetch each time the panel opens. Empty accelerator = removed, hidden.
  const [systemRows, setSystemRows] = useState<{ description: string; parts: string[] }[]>([]);
  useWatchEffect(() => {
    if (!s.shortcutsPanelOpen) return;
    getDesktopShortcutConfig().then((cfg) => {
      if (!cfg) return;
      setSystemRows(
        DESKTOP_SHORTCUTS
          .filter((d) => cfg.shortcuts[d.key])
          .map((d) => ({ description: d.label, parts: formatAcceleratorParts(cfg.shortcuts[d.key]) }))
      );
    });
  }, [s.shortcutsPanelOpen]);

  // Live bindings: a rebound action shows its own keys, an unbound one drops out.
  const flowsOn = useWorkspaceFeature("line");
  const bindingsVersion = useKeyBindingsVersion();
  const changed = new Set((s.clientState.ui?.key_bindings ?? []).map((o) => o.action));
  const sections = useMemo(() => {
    type Row = { key: string; description: string; parts: string[]; action?: ShortcutAction };
    const result: { label: string; accent: string; rows: Row[] }[] = [];
    const rowOf = (a: ShortcutSection["actions"][number]): Row => ({ key: a.action, action: a.def.fixed ? undefined : a.action, description: a.label, parts: formatShortcutParts(a.def) });
    // The code editor's keys in one section: its app shortcuts (code.*),
    // then each key the editor claims itself, read from the palette's list,
    // so the panel and the palette show one set.
    const editor = {
      label: "Editor",
      accent: "bg-sol-cyan",
      rows: [
        ...visibleShortcutSections(flowsOn, getShortcutsByContext).flatMap((sec) => sec.actions.filter((a) => isEditorAction(a.action)).map(rowOf)),
        ...EDITOR_PALETTE_COMMANDS.filter((c) => c.editorKey).map((c) => ({ key: `editor:${editorPaletteKey(c)}`, description: c.label, parts: formatAcceleratorParts(c.editorKey!) })),
      ],
    };
    for (const sec of visibleShortcutSections(flowsOn, getShortcutsByContext)) {
      const actions = sec.actions.filter((a) => !isEditorAction(a.action));
      if (actions.length > 0) result.push({ label: sec.label, accent: sec.accent, rows: actions.map(rowOf) });
      // After Global, or first while a code editor is on screen.
      if (sec.when === undefined) {
        const editorOnScreen = s.shortcutsPanelOpen && typeof document !== "undefined" && !!document.querySelector("[data-code-workspace]");
        if (editorOnScreen) result.unshift(editor);
        else result.push(editor);
      }
      // The composer's send chords live in their own table (they run from a
      // focused textarea, outside the registry); they read as the
      // conversation's companion, so they file right under it.
      if (sec.when === "conversation") {
        result.push({
          label: "Composer",
          accent: "bg-sol-violet",
          rows: SEND_CHORDS.map((c) => ({ key: c.accel, description: c.label, parts: formatAcceleratorParts(c.accel) })),
        });
      }
    }
    // A board on screen answers to its own keys (they run inside the canvas, outside the registry): they lead the panel.
    if (s.shortcutsPanelOpen && typeof document !== "undefined" && document.querySelector("[data-board]:not(.is-readonly)")) {
      result.unshift(...BOARD_SHORTCUT_SECTIONS.map((g) => ({
        label: `Board · ${g.title}`,
        accent: "bg-sol-yellow",
        rows: g.rows.map(([description, parts]) => ({ key: `board:${g.title}:${description}`, description, parts })),
      })));
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [flowsOn, bindingsVersion, s.shortcutsPanelOpen]);

  return (
    <div
      className="h-full shrink-0 overflow-hidden transition-[width] duration-200 ease-out"
      style={{ width: s.shortcutsPanelOpen ? 320 : 0 }}
    >
      {everOpened.current && <div className="h-full w-[320px] bg-sol-bg border-l border-sol-border/60 flex flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-sol-border/40">
          <div className="flex items-center gap-2">
            <Keyboard className="w-4 h-4 text-sol-cyan" />
            <span className="text-sm font-semibold text-sol-text tracking-tight">Shortcuts</span>
          </div>
          <button
            onClick={s.toggleShortcutsPanel}
            className="p-1 rounded text-sol-text-dim hover:text-sol-text hover:bg-sol-bg-alt transition-colors"
            aria-label="Close shortcuts"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
          {systemRows.length > 0 && (
            <section>
              <div className="flex items-center gap-2 mb-2">
                <div className="w-1.5 h-1.5 rounded-full bg-sol-magenta" />
                <h3 data-cc-help-heading className="text-mark font-semibold uppercase tracking-[0.12em] text-sol-text-dim">System-wide</h3>
              </div>
              <div className="space-y-0.5">
                {systemRows.map((row) => (
                  <ShortcutRow key={row.description} description={row.description} parts={row.parts} />
                ))}
              </div>
              <p className="mt-1.5 text-meta text-sol-text-dim">
                Work from any app. Customize or remove in Settings → Desktop.
              </p>
            </section>
          )}
          {sections.map(({ label, accent, rows }) => (
            <section key={label}>
              <div className="flex items-center gap-2 mb-2">
                <div className={`w-1.5 h-1.5 rounded-full ${accent}`} />
                <h3 data-cc-help-heading className="text-mark font-semibold uppercase tracking-[0.12em] text-sol-text-dim">{label}</h3>
              </div>
              <div className="space-y-0.5">
                {rows.map((row) => (
                  <ShortcutRow key={row.key} description={row.description} parts={row.parts} changed={!!row.action && changed.has(row.action)} onRebind={row.action ? () => rebindShortcut(row.action) : undefined} />
                ))}
              </div>
            </section>
          ))}
        </div>

        <div className="px-4 py-2.5 border-t border-sol-border/30 text-meta text-sol-text-dim flex items-center gap-1.5 whitespace-nowrap">
          <MenuKeyCaps action="ui.toggleShortcutsHelp" className="contents" /> toggles this panel
          <span className="ml-auto flex items-center gap-3">
            <button
              onClick={() => rebindShortcut()}
              className="text-sol-text-dim hover:text-sol-cyan transition-colors"
            >
              Customize
            </button>
            {triageBarHidden && (
              <button
                onClick={toggleTriageBarCompact}
                className="text-sol-text-dim hover:text-sol-cyan transition-colors"
              >
                Show triage bar
              </button>
            )}
            <button
              onClick={() => s.setToursPanelOpen(true)}
              className="text-sol-text-dim hover:text-sol-cyan transition-colors"
            >
              Tours
            </button>
          </span>
        </div>
      </div>}
    </div>
  );
}

/** A row with `onRebind` is a button: pressing it opens the keyboard
 *  settings on that action, already listening for the new keys. */
function ShortcutRow({ description, parts, changed, onRebind }: { description: string; parts: string[]; changed?: boolean; onRebind?: () => void }) {
  const body = (
    <>
      {/* A long name wraps rather than pushing its keys out of the panel. */}
      <span className="min-w-0 flex-1 text-xs text-sol-text-muted group-hover:text-sol-text transition-colors">
        {changed && <span className="mr-1.5 inline-block h-1.5 w-1.5 rounded-full bg-sol-cyan align-middle" />}
        {description}
      </span>
      <span className="shrink-0 flex items-center gap-[3px] rounded group-hover:ring-1 group-hover:ring-sol-cyan/40 group-hover:ring-offset-2 group-hover:ring-offset-sol-bg transition-shadow">
        {parts.map((part, i) => (
          <KeyCap key={i}>{part}</KeyCap>
        ))}
      </span>
    </>
  );
  if (!onRebind) return <div className="flex items-center justify-between gap-3 py-1 group">{body}</div>;
  return (
    <button onClick={onRebind} aria-label={`Change shortcut: ${description}`} className="flex w-full items-center justify-between gap-3 py-1 text-left group">
      {body}
    </button>
  );
}

/** An action's binding, as caps. `className` exists because the same caps read
 *  as a menu's right-hand accelerator in one place and as an inline hint in
 *  another; the default is the menu. */
export function MenuKeyCaps({
  action,
  className = "ml-auto flex items-center gap-[2px]",
}: {
  action: ShortcutAction;
  className?: string;
}) {
  const parts = useShortcutParts(action);
  if (!parts) return null;
  return (
    <span className={className}>
      {parts.map((part, i) => (
        <KeyCap key={i} size="xs">{part}</KeyCap>
      ))}
    </span>
  );
}

// A tooltip may stay open only while its trigger holds the pointer or focus.
// Fail open (true) where :hover matching is unsupported (jsdom) so tests and
// odd embedders keep the plain Radix behavior.
function isTooltipAnchored(el: HTMLElement): boolean {
  try {
    if (el.matches(":hover")) return true;
  } catch {
    return true;
  }
  const active = document.activeElement;
  return active === el || el.contains(active);
}

// Rich tooltip for icon buttons: label plus the bound shortcut rendered as
// KeyCaps (never plain-text key glyphs — see UI conventions). Replaces native
// `title` attributes, which can't render keycaps and double up with Radix.
// A tooltip closes the moment the pointer leaves its trigger, so it holds
// words only. A panel with something to read, select or press goes in
// ui/HoverCard, which stays open while the pointer crosses onto it.
export function ShortcutTooltip({ label, action, accel, hint, side = "bottom", align, eager = false, children }: {
  label: ReactNode;
  action?: ShortcutAction;
  /** A chord with no registry action (the composer's SEND_CHORDS), in accelerator syntax. */
  accel?: string;
  // Optional trailing note rendered dimmed after the keycaps, e.g. "cycles" for a
  // key that steps through options rather than toggling.
  hint?: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  eager?: boolean;
  children: ReactNode;
}) {
  // Lazy: hundreds of these mount at once (every card action, every header
  // button), and the Radix provider/portal tree is ~15 fibers per instance —
  // most of the inbox's fiber count was tooltip plumbing for affordances the
  // user never hovers. Until the first pointer/focus touches the trigger,
  // render the child alone; then mount Radix for good and drive the FIRST
  // show ourselves (Radix missed the pointerenter that armed us).
  const hoverOff = useContext(HoverCardsOff);
  const [armed, setArmed] = useState(eager);
  const [open, setOpen] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);

  useMountEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); });

  // Stuck-open guard. Arming swaps the tree (bare child → Radix trigger), which
  // remounts the DOM node, so the pointerleave that should cancel/close can land
  // on a node with no handler — or never fire at all when the list scrolls under
  // a stationary cursor. A controlled tooltip that opens with the pointer already
  // elsewhere has no event left to close it, so while open we close on any
  // evidence the pointer isn't on the trigger.
  useWatchEffect(() => {
    if (!open) return;
    const closeIfAway = (e?: Event) => {
      const el = triggerRef.current;
      if (!el || !el.isConnected) { setOpen(false); return; }
      if (e instanceof PointerEvent && e.target instanceof Node && el.contains(e.target)) return;
      if (!isTooltipAnchored(el)) setOpen(false);
    };
    window.addEventListener("scroll", closeIfAway, { capture: true, passive: true });
    window.addEventListener("pointermove", closeIfAway, { capture: true, passive: true });
    window.addEventListener("blur", closeIfAway);
    return () => {
      window.removeEventListener("scroll", closeIfAway, { capture: true });
      window.removeEventListener("pointermove", closeIfAway, { capture: true });
      window.removeEventListener("blur", closeIfAway);
    };
  }, [open]);

  // A surface that opens nothing on hover (HoverCardsOff) never arms: no tooltip, no window listeners.
  if (!isValidElement(children) || hoverOff) {
    return <>{children}</>;
  }

  if (!armed) {
    const arm = (e: any) => {
      triggerRef.current = e.currentTarget as HTMLElement;
      if (timerRef.current) clearTimeout(timerRef.current);
      // The first show is ours (Radix missed the arming pointerenter), so the
      // "still hovering?" check Radix would do is ours too.
      timerRef.current = setTimeout(() => {
        const el = triggerRef.current;
        if (el && el.isConnected && isTooltipAnchored(el)) setOpen(true);
      }, 300);
      setArmed(true);
    };
    const childProps = children.props as Record<string, any>;
    return cloneElement(children as React.ReactElement<any>, {
      onPointerEnter: (e: any) => { childProps.onPointerEnter?.(e); arm(e); },
      onFocus: (e: any) => { childProps.onFocus?.(e); arm(e); },
    });
  }

  const cancelFirstShow = () => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
  };
  const defs = action ? getShortcutsForAction(action) : [];
  const parts = defs.length > 0 ? formatShortcutParts(defs[0]) : accel ? formatAcceleratorParts(accel) : null;
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip open={open} onOpenChange={(v) => { cancelFirstShow(); setOpen(v); }}>
        <TooltipTrigger asChild ref={(node) => { triggerRef.current = node; }} onPointerLeave={cancelFirstShow} onBlur={cancelFirstShow}>{children}</TooltipTrigger>
        {/* Bounded width + wrap: a label that carries a sentence (a trigger's
            standing prompt, a long path) folds into lines instead of running
            one unbroken row across the viewport and clipping. */}
        <TooltipContent
          side={side}
          align={align}
          collisionPadding={8}
          className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 max-w-[min(360px,calc(100vw-16px))] bg-sol-bg text-sol-text border border-sol-border shadow-md"
        >
          <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
          {parts && (
            <span className="flex items-center gap-[2px]">
              {parts.map((part, i) => (
                <KeyCap key={i} size="xs">{part}</KeyCap>
              ))}
            </span>
          )}
          {hint && <span className="text-sol-text-dim">{hint}</span>}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
