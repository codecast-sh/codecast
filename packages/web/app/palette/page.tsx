import { useCallback, useState } from "react";
import { CommandPalette } from "../../components/CommandPalette";
import { ComposeView } from "../../components/ComposeView";
import { ShortcutProvider } from "../../shortcuts";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { useEnsureDispatch } from "../../hooks/useEnsureDispatch";
import { useLiveInboxSessions } from "../../hooks/useLiveInboxSessions";
import { isElectron, bridge } from "../../lib/desktop";
import { takeComposeShot, type ComposeShot } from "../../lib/desktopComposeShot";
import { useSyncReplication } from "../../hooks/useSyncRole";

export default function PalettePage() {
  return (
    <ShortcutProvider>
      <div className="h-screen w-screen flex items-start justify-center pt-2">
        <PaletteRoot />
      </div>
    </ShortcutProvider>
  );
}

/**
 * The single always-on-top palette window renders one of two surfaces:
 *   - search   → the command palette (Cmd+K style), the default.
 *   - compose  → the floating new-session popup (ComposeView).
 * Electron flips the mode via `compose-show` / `palette-show`; in the browser
 * the in-page `codecast-compose` event (from the palette's "New session" item)
 * does the same. `composeNonce` remounts ComposeView so each open starts on a
 * fresh blank session.
 */
function PaletteRoot() {
  useEnsureDispatch();
  // Follower-only: the palette never mounts the full shell, so it is never
  // elected sync host; with a host alive its inbox feed arrives by replication.
  useSyncReplication(false);
  return <ReadyPaletteRoot />;
}

function ReadyPaletteRoot() {
  // The palette window hydrates the store from IDB but, unlike the main app
  // shell, never wires the server dispatch — so creating/sending a session here
  // would no-op (asyncAction returns undefined without a dispatch). Wire it so
  // the compose popup can start sessions on its own. Idempotent across windows.
  // Keep this window's `sessions` cache live (NOT just the cold IDB snapshot).
  // The compose popup reuses a blank session via findReusableBlankSession; on a
  // stale snapshot a session that has since gained messages still looks blank, so
  // the first message lands in that existing conversation. This is the same live
  // list the in-app New Session reads — minus the heavy recovery/sound/crawl
  // machinery — so both paths decide reuse from identical truth. It also keeps the
  // standalone command palette's recent-session list current.
  useLiveInboxSessions();

  const [mode, setMode] = useState<"search" | "compose">("search");
  const [composeNonce, setComposeNonce] = useState(0);
  const [composeQuery, setComposeQuery] = useState("");
  // Bumped on every search ask, so a repeat ask for the face already painted
  // still gets its ack below (setMode alone would not re-render).
  const [searchNonce, setSearchNonce] = useState(0);

  // A screenshot the shell framed for this open (lib/desktopComposeShot).
  const [composeShot, setComposeShot] = useState<ComposeShot | null>(null);

  const enterCompose = useCallback((query: string, shot: ComposeShot | null = null) => {
    setComposeQuery(query);
    setComposeShot(shot);
    setComposeNonce((n) => n + 1);
    setMode("compose");
  }, []);

  // Electron drives the mode: new-session shortcut/menus → compose-show,
  // command-palette shortcut → palette-show.
  useWatchEffect(() => {
    if (!isElectron()) return;
    // The shell may hold a screenshot for this open (its screenshot
    // shortcut): take it before painting, so the composer mounts with it.
    const offCompose = window.__CODECAST_ELECTRON__?.onComposeShow?.(() => {
      void takeComposeShot().then((shot) => enterCompose("", shot));
    });
    const offPalette = window.__CODECAST_ELECTRON__?.onPaletteShow?.(() => {
      setMode("search");
      setSearchNonce((n) => n + 1);
    });
    return () => { offCompose?.(); offPalette?.(); };
  }, [enterCompose]);

  // In-page handoff from the command palette's "New session: <query>" item.
  useWatchEffect(() => {
    const handler = (e: Event) => enterCompose((e as CustomEvent<string>).detail || "");
    window.addEventListener("codecast-compose", handler);
    return () => window.removeEventListener("codecast-compose", handler);
  }, [enterCompose]);

  // Tell the Electron shell the requested face is mounted + painted. The shell
  // holds the window hidden until this ack (or a short fallback) so it never
  // flashes the previous face before the swap, and asks again when the ack
  // names the other face (a reloaded page boots on search). It must run after
  // the listener effect above, so that second ask has a listener. rAF defers
  // to after paint; a no-op in the browser (bridge() returns undefined
  // off-desktop).
  useWatchEffect(() => {
    if (!isElectron()) return;
    const raf = requestAnimationFrame(() => bridge("paletteReady")?.(mode));
    return () => cancelAnimationFrame(raf);
  }, [mode, composeNonce, searchNonce]);

  if (mode === "compose") {
    return <ComposeView key={composeNonce} initialQuery={composeQuery} shot={composeShot ?? undefined} />;
  }
  // Keyed per show: the palette snapshots its search index and recents when it
  // mounts (as the main window's does on every open), and this window never
  // closes, so each show starts a fresh instance with fresh data.
  return <CommandPalette standalone key={searchNonce} />;
}
