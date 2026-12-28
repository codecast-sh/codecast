"use client";

import { useCallback, useRef, useState } from "react";
import { Split } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { MessageInput } from "../MessageInput";
import { ComposerAttachButton } from "../chat/ComposerAttachButton";
import type { MentionItem } from "../editor/MentionList";
import type { SkillItem } from "../../lib/conversationProcessor";
import type { ForkDialogTarget } from "../../hooks/useForkActions";
import { useConversationFileDrop } from "../../hooks/useConversationFileDrop";
import { useT } from "../../hooks/useI18n";

/**
 * Compact dialog popup opened from a message's fork button, hosting the real
 * conversation MessageInput so the user can compose the forked message (with
 * images, files, mentions, commands and dictation) before creating the branch.
 */
export function ForkMessageDialog({
  parentConversationId,
  target,
  agentType,
  mentionTeamId,
  skills,
  filePaths,
  mentionItemsRef,
  onMentionQuery,
  onForkAtAnchor,
  onClose,
}: {
  parentConversationId: string;
  target: ForkDialogTarget | null;
  agentType?: string;
  mentionTeamId?: string;
  skills?: SkillItem[];
  filePaths?: string[];
  mentionItemsRef?: React.MutableRefObject<MentionItem[]>;
  onMentionQuery?: (q: string) => void;
  onForkAtAnchor: (anchorUuid: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const t = useT();
  const contentRef = useRef<HTMLDivElement>(null);
  const escapeOwnedRef = useRef(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const { dropFilesRef, isDragging, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useConversationFileDrop({ anyFile: true });

  const anchorUuid = target?.anchorUuid;
  const handleForkTarget = useCallback(async () => {
    if (!anchorUuid) return null;
    return onForkAtAnchor(anchorUuid);
  }, [anchorUuid, onForkAtAnchor]);

  const draftKey = target ? `fork:${parentConversationId}:${target.messageUuid}` : "";

  const handleKeyDownCapture = useCallback((e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented || escapeOwnedRef.current) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  }, [onClose]);

  const handleOutsideEvent = useCallback((e: { target: EventTarget | null; preventDefault: () => void }) => {
    const el = e.target as HTMLElement | null;
    if (el?.closest('[role="listbox"], [data-radix-popper-content-wrapper]')) {
      e.preventDefault();
    }
  }, []);

  return (
    <Dialog open={!!target} onOpenChange={(open) => { if (!open) { setLightboxOpen(false); onClose(); } }}>
      <DialogContent
        ref={contentRef}
        data-cc-fork-dialog
        hideClose={lightboxOpen}
        style={lightboxOpen ? { transform: "none" } : undefined}
        className={lightboxOpen
          ? "left-0 right-0 top-auto bottom-4 mx-auto w-[calc(100vw-2rem)] max-w-2xl p-0 gap-0 border-transparent bg-transparent shadow-none modern:border-transparent modern:bg-transparent modern:shadow-none text-sol-text [--composer-max-h:40vh] overflow-visible"
          : "w-[calc(100vw-2rem)] max-w-2xl p-4 gap-3 border-sol-border bg-sol-bg text-sol-text [--composer-max-h:40vh] overflow-visible"}
        onOpenAutoFocus={(e) => {
          const input = contentRef.current?.querySelector<HTMLTextAreaElement>("textarea[data-chat-input]");
          if (input) {
            e.preventDefault();
            input.focus();
            const len = input.value.length;
            input.setSelectionRange(len, len);
          }
        }}
        onEscapeKeyDown={(e) => {
          if (escapeOwnedRef.current) e.preventDefault();
        }}
        onPointerDownOutside={handleOutsideEvent}
        onInteractOutside={handleOutsideEvent}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div className="flex flex-col gap-3 min-w-0" onKeyDownCapture={handleKeyDownCapture}>
          <div className={lightboxOpen ? "hidden" : "flex items-center gap-2 pr-7"}>
            <Split className="w-3.5 h-3.5 text-sol-cyan shrink-0" aria-hidden />
            <DialogTitle className="text-sm font-medium text-sol-text">
              {t("Fork from here")}
            </DialogTitle>
          </div>
          <DialogDescription className="sr-only">
            {t("Write a message to fork the conversation from this point")}
          </DialogDescription>

          {target?.preview && !lightboxOpen && (
            <div
              data-cc-fork-preview
              className="border-l-2 border-sol-cyan/40 pl-2.5 text-xs text-sol-text-muted line-clamp-2 break-words"
            >
              {target.preview}
            </div>
          )}

          {target && (
            <div className="relative min-w-0">
              {isDragging && (
                <div className="absolute inset-0 z-20 flex items-center justify-center rounded-xl border-2 border-dashed border-sol-cyan bg-sol-bg/95 text-xs font-medium text-sol-cyan pointer-events-none">
                  {t("Drop files to attach")}
                </div>
              )}
              <MessageInput
                key={draftKey}
                conversationId={draftKey}
                inline
                embedded
                autoFocusInput
                initialDraft={target.initialDraft}
                agentType={agentType}
                skills={skills}
                filePaths={filePaths}
                mentionItemsRef={mentionItemsRef}
                onMentionQuery={onMentionQuery}
                mentionTeamId={mentionTeamId}
                acceptFiles
                onDropFiles={dropFilesRef}
                onLightboxChange={setLightboxOpen}
                composerFoot={
                  <ComposerAttachButton
                    dropRef={dropFilesRef}
                    anyFile
                    className="flex h-7 w-7 items-center justify-center rounded-full text-sol-text-dim hover:text-sol-text hover:bg-sol-bg/50 transition-colors"
                  />
                }
                composerPlaceholder={t("Message for the fork…")}
                escapeOwnedRef={escapeOwnedRef}
                escapeCloses
                onForkTarget={handleForkTarget}
                onMessageSent={onClose}
              />
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
