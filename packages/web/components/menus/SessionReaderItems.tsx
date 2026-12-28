"use client";

// The session menu's items that are the reader's own (their unread mark, pin,
// label and stash): a teammate's session offers them too, because none of them
// changes the session for anyone else.
import * as React from "react";
import { Archive, Check, MailOpen, Pin, PinOff, Tag } from "lucide-react";
import { toast } from "sonner";
import { CtxItem, CtxSeparator, CtxSub, CtxSubContent, CtxSubTrigger } from "../ui/context-menu";
import { convBucketMap, sortLabels, useInboxStore, type InboxSession } from "../../store/inboxStore";
import { toggleSessionsLikeFirst } from "../../store/undoActions";
import { gestureToast } from "../../store/undoStack";
import { getLabelColor } from "../../lib/labelColors";
import { cn } from "../../lib/utils";

export function SessionUnreadItem({ id }: { id: string }) {
  return (
    <CtxItem
      icon={MailOpen}
      shortcut="session.markUnread"
      onSelect={() => {
        useInboxStore.getState().markSessionUnread(id);
        toast.success("Marked unread");
      }}
    >
      Mark unread
    </CtxItem>
  );
}

export function SessionPinItem({ session }: { session: InboxSession }) {
  const id = session._id;
  return (
    <CtxItem
      icon={session.is_pinned ? PinOff : Pin}
      shortcut="session.pin"
      onSelect={() => {
        toggleSessionsLikeFirst([id], "pin");
      }}
    >
      {session.is_pinned ? "Unpin session" : "Pin session"}
    </CtxItem>
  );
}

export function SessionLabelMenu({ session }: { session: InboxSession }) {
  const id = session._id;
  // One-shot snapshots: labels don't churn while a menu is open.
  const labels = React.useMemo(() => sortLabels(useInboxStore.getState().buckets as any), []);
  const currentBucketId = React.useMemo(
    () => convBucketMap(useInboxStore.getState().bucketAssignments)[id],
    [id],
  );
  return (
    <CtxSub>
      <CtxSubTrigger icon={Tag}>Label</CtxSubTrigger>
      <CtxSubContent className="min-w-[190px]">
        {labels.map((b: any) => {
          const color = getLabelColor(b.name || "");
          return (
            <CtxItem
              key={b._id}
              leading={<span className={cn("inline-block size-2 rounded-full shrink-0", color.dot)} />}
              trailing={currentBucketId === b._id ? <Check className="size-3.5 text-sol-cyan" /> : undefined}
              onSelect={() => {
                gestureToast(`Filed under "${b.name}"`, () => useInboxStore.getState().assignSessionToBucket(id, b._id));
              }}
            >
              {b.name}
            </CtxItem>
          );
        })}
        {currentBucketId && (
          <CtxItem
            onSelect={() => {
              gestureToast("Label removed", () => useInboxStore.getState().assignSessionToBucket(id, null));
            }}
          >
            Remove label
          </CtxItem>
        )}
        {(labels.length > 0 || currentBucketId) && <CtxSeparator />}
        <CtxItem shortcut="session.moveToBucket" onSelect={() => useInboxStore.getState().openPalette({ targets: [session], targetType: "session", mode: "bucket" })}>
          New label…
        </CtxItem>
      </CtxSubContent>
    </CtxSub>
  );
}

export function SessionStashItem({ id, onStash }: { id: string; onStash?: () => void }) {
  return (
    <CtxItem
      icon={Archive}
      shortcut="session.stash"
      onSelect={onStash ?? (() => useInboxStore.getState().stashSession(id))}
    >
      Stash
    </CtxItem>
  );
}
