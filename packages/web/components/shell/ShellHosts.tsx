import { Suspense } from "react";
import { AppAddressBarHost } from "../AppAddressBar";
import { useRouter } from "next/navigation";
import { ErrorBoundary } from "../ErrorBoundary";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useCurrentUser } from "../../hooks/useCurrentUser";
import { useCallsAvailable, useTeamFeature } from "../../lib/teamFeatures";
import { useInboxStore, type CreateModalKind } from "../../store/inboxStore";
import { teamMembersOf } from "../../lib/activeTeam";
import { lazyNamed } from "../../lib/lazyNamed";

const CommandPalette = lazyNamed(() => import("../CommandPalette"), "CommandPalette");
// Past the boot's own work: the first paint, the cache hydrate, the first syncs.
const PALETTE_WARM_DELAY_MS = 4000;
const PeopleWallModal = lazyNamed(() => import("../people/PeopleWallModal"), "PeopleWallModal");
const CreateTaskModal = lazyNamed(() => import("../CreateTaskModal"), "CreateTaskModal");
const CreateDocModal = lazyNamed(() => import("../CreateDocModal"), "CreateDocModal");
const CreateChannelModal = lazyNamed(() => import("../CreateChannelModal"), "CreateChannelModal");
const NewMessageModal = lazyNamed(() => import("../chat/NewMessageModal"), "NewMessageModal");

// The create dialogs (New → Task, Doc, Plan, Channel, Huddle; the palette's
// Create group; the board's "+"). One host for the window, mounted at every
// width: it used to live inside the desktop Sidebar, which a phone does not
// mount, so every create there did nothing. It reads the roster and the rest
// only while a dialog is open.
export function CreateModalHost() {
  const kind = useInboxStore((s) => s.createModal);
  if (!kind) return null;
  return (
    // A crash costs the dialog, not the shell; the fallback closes it so the
    // next open starts clean.
    <ErrorBoundary name="Create dialog" fallback={<CloseCreateModalOnCrash />}>
      <CreateModal kind={kind} />
    </ErrorBoundary>
  );
}

function CloseCreateModalOnCrash() {
  useMountEffect(() => useInboxStore.getState().closeCreateModal());
  return null;
}

function CreateModal({ kind }: { kind: CreateModalKind }) {
  const router = useRouter();
  const { user: currentUser } = useCurrentUser();
  const teamMembers = useInboxStore(teamMembersOf);
  const defaults = useInboxStore((s) => s.createModalDefaults);
  const closeCreateModal = useInboxStore((s) => s.closeCreateModal);
  // Per-team opt-ins: no channel dialog without chat, no huddle without calls.
  const chatOn = useTeamFeature("chat");
  const callsOn = useCallsAvailable();
  const close = () => closeCreateModal();
  return (
    <Suspense fallback={null}>
      {kind === "task" && (
        <CreateTaskModal onClose={close} teamMembers={teamMembers ?? []} currentUser={currentUser} defaults={defaults} />
      )}
      {kind === "doc" && <CreateDocModal onClose={close} initialType="note" />}
      {kind === "plan" && <CreateDocModal onClose={close} initialType="plan" />}
      {kind === "chat" && chatOn && (
        <CreateChannelModal
          onClose={close}
          // The stub id is what the rail already shows; the tab path follows the
          // supersede when the server row lands (rekeyId).
          onCreated={(channelId) => router.push(`/chat/${channelId}`)}
        />
      )}
      {/* "New huddle" is the new-message field with a huddle intent: the
          same people/rooms search, ending in a ring instead of a room. */}
      {kind === "huddle" && callsOn && <NewMessageModal intent="huddle" onClose={close} />}
    </Suspense>
  );
}

// The palette and the people wall each mount only while open. Their open
// flags live in these leaves, so opening one re-renders the leaf, not the shell.
// The address bar is the palette's sibling overlay and rides the same host.
export function PaletteHost() {
  const open = useInboxStore((s) => s.palette.open);
  // Once the app has settled, load the palette's code and build its search
  // entries in idle time, so the first ⌘K neither waits on a download nor
  // builds tens of thousands of entries on its first key.
  useMountEffect(() => {
    let cancelWarm: (() => void) | undefined;
    const timer = setTimeout(() => {
      void import("../CommandPalette").catch(() => {});
      void import("../../lib/paletteRecents").then((m) => { cancelWarm = m.warmPaletteSearch(() => useInboxStore.getState() as any); }).catch(() => {});
    }, PALETTE_WARM_DELAY_MS);
    return () => { clearTimeout(timer); cancelWarm?.(); };
  });
  return (
    <>
      {open && (
        <ErrorBoundary name="CommandPalette" level="inline">
          <Suspense fallback={<PaletteKeyCatcher />}><CommandPalette /></Suspense>
        </ErrorBoundary>
      )}
      <ErrorBoundary name="AppAddressBar" level="inline">
        <AppAddressBarHost />
      </ErrorBoundary>
    </>
  );
}

// Holds focus while the palette's code downloads (a ⌘K right after boot, before
// the warm-up above has fetched it). Without it the composer keeps focus and
// the start of the palette query lands in the message draft. What is typed here
// becomes the palette's initial query, which it reads when it mounts.
function PaletteKeyCatcher() {
  return (
    <input
      autoFocus
      aria-label="Action or jump to..."
      style={{ position: "fixed", top: 0, left: 0, width: 1, height: 1, opacity: 0, pointerEvents: "none" }}
      onChange={(e) => {
        const initialQuery = e.currentTarget.value;
        useInboxStore.setState((s) => ({ palette: { ...s.palette, initialQuery } }));
      }}
      onKeyDown={(e) => { if (e.key === "Escape") useInboxStore.getState().closePalette(); }}
    />
  );
}

// The wall of faces, over the main window. Mounted here rather than on a
// route because it is a gesture, not a place: you open it, hold somebody,
// and it goes away. It renders nothing and subscribes to nothing while shut.
export function PeopleWallHost() {
  const open = useInboxStore((s) => s.peopleWallOpen);
  if (!open) return null;
  return (
    <ErrorBoundary name="PeopleWallModal" level="panel">
      <Suspense fallback={null}><PeopleWallModal /></Suspense>
    </ErrorBoundary>
  );
}
