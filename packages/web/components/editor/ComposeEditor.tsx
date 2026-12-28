import { useRef, useImperativeHandle, forwardRef } from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import type { Instance as TippyInstance } from "tippy.js";
import { BubbleToolbar } from "./BubbleToolbar";
import { createBaseExtensions, createMentionExtension, type MentionQueryFn } from "./editorExtensions";
import { useMountEffect } from "../../hooks/useMountEffect";
import { hasOpenModal } from "../../shortcuts";
import "./editor.css";

export interface ComposeEditorHandle {
  getMarkdown: () => string;
  focus: () => void;
  clear: () => void;
  insertText: (text: string) => void;
  setMarkdown: (markdown: string) => void;
}

interface ComposeEditorProps {
  initialContent: string;
  onMentionQuery: MentionQueryFn;
  onImagePaste?: (file: File) => void;
  onSubmit: () => void;
  onExit: () => void;
  onContentChange?: (hasContent: boolean) => void;
  // Live markdown on every edit — used by the comment composer to broadcast the
  // draft as typing presence.
  onTextChange?: (markdown: string) => void;
  // Chat composers want Enter to send (Shift+Enter for a newline) instead of the
  // default Mod-Enter; leave off for the multi-line compose popup.
  submitOnEnter?: boolean;
  placeholder?: string;
}

export const ComposeEditor = forwardRef<ComposeEditorHandle, ComposeEditorProps>(
  ({ initialContent, onMentionQuery, onImagePaste, onSubmit, onExit, onContentChange, onTextChange, submitOnEnter, placeholder }, ref) => {
    const onSubmitRef = useRef(onSubmit);
    onSubmitRef.current = onSubmit;
    const onExitRef = useRef(onExit);
    onExitRef.current = onExit;
    const onImagePasteRef = useRef(onImagePaste);
    onImagePasteRef.current = onImagePaste;
    const onContentChangeRef = useRef(onContentChange);
    onContentChangeRef.current = onContentChange;
    const onTextChangeRef = useRef(onTextChange);
    onTextChangeRef.current = onTextChange;
    const submitOnEnterRef = useRef(submitOnEnter);
    submitOnEnterRef.current = submitOnEnter;
    const containerRef = useRef<HTMLDivElement>(null);
    const pmSawEscapeRef = useRef<KeyboardEvent | null>(null);

    // Fallback Escape handler for hosts where Radix Dialog prevented default in
    // capture phase (so ProseMirror skips the keydown) or where Escape is
    // dispatched outside the editable node. When ProseMirror already saw the
    // event (mention popup or ComposeKeymap below), stand down.
    useMountEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        if (pmSawEscapeRef.current === e) return;
        if (hasOpenModal(containerRef.current)) return;
        if (document.querySelector("[data-cc-lightbox]")) return;
        const tippyEl = document.querySelector<HTMLElement & { _tippy?: TippyInstance }>("[data-tippy-root]");
        if (tippyEl?._tippy?.state.isVisible) {
          tippyEl._tippy.hide();
          e.stopPropagation();
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        onExitRef.current();
      };
      document.addEventListener("keydown", onKeyDown);
      return () => document.removeEventListener("keydown", onKeyDown);
    });

    const ComposeKeymap = useRef(
      Extension.create({
        name: "composeKeymap",
        // Beat the StarterKit's default Enter (split paragraph) so submitOnEnter
        // wins. The mention dropdown intercepts Enter even earlier (a plugin
        // handleKeyDown), so accepting a suggestion still works.
        priority: 1000,
        addKeyboardShortcuts() {
          return {
            // Enter submits when the consumer opts in AND the mention dropdown
            // isn't open (its own keymap takes Enter first to accept a suggestion).
            Enter: () => {
              if (!submitOnEnterRef.current) return false;
              onSubmitRef.current();
              return true;
            },
            "Mod-Enter": () => {
              onSubmitRef.current();
              return true;
            },
            "Mod-Shift-e": () => {
              onExitRef.current();
              return true;
            },
            Escape: () => {
              onExitRef.current();
              return true;
            },
          };
        },
      })
    ).current;

    const extensions = [
      ...createBaseExtensions({
        placeholder: placeholder || "Compose your message... / for commands, @ to mention",
        withTables: false,
      }),
      ...(onMentionQuery ? [createMentionExtension(onMentionQuery)] : []),
      ComposeKeymap,
    ];

    const editor = useEditor({
      extensions,
      content: initialContent,
      editable: true,
      autofocus: "end",
      editorProps: {
        attributes: {
          class: "doc-editor-content focus:outline-none",
        },
        handleKeyDown: (_view, event) => {
          if (event.key === "Escape") pmSawEscapeRef.current = event;
          return false;
        },
        handlePaste: (_view, event) => {
          const items = event.clipboardData?.items;
          if (!items || !onImagePasteRef.current) return false;
          for (const item of Array.from(items)) {
            if (item.type.startsWith("image/")) {
              const file = item.getAsFile();
              if (!file) continue;
              event.preventDefault();
              onImagePasteRef.current(file);
              return true;
            }
          }
          return false;
        },
        handleDrop: (_view, event) => {
          const files = event.dataTransfer?.files;
          if (!files?.length || !onImagePasteRef.current) return false;
          const imageFiles = Array.from(files).filter(f => f.type.startsWith("image/"));
          if (!imageFiles.length) return false;
          event.preventDefault();
          imageFiles.forEach(f => onImagePasteRef.current!(f));
          return true;
        },
      },
      onUpdate: ({ editor: e }) => {
        const md = (e.storage as any).markdown?.getMarkdown() ?? e.getText();
        onContentChangeRef.current?.(md.trim().length > 0);
        onTextChangeRef.current?.(md);
      },
    });

    useImperativeHandle(ref, () => ({
      getMarkdown: () => {
        if (!editor) return "";
        return (editor.storage as any).markdown?.getMarkdown() ?? editor.getText();
      },
      focus: () => editor?.commands.focus("end"),
      clear: () => editor?.commands.clearContent(),
      insertText: (text: string) => { editor?.chain().focus().insertContent(text).run(); },
      // Replaces the whole document, so it keeps the caret at the end rather
      // than trying to preserve a position that the new text may not have.
      setMarkdown: (markdown: string) => { editor?.commands.setContent(markdown); },
    }));

    if (!editor) return null;

    return (
      <div ref={containerRef} className="compose-editor doc-editor">
        <BubbleToolbar editor={editor} />
        <EditorContent editor={editor} />
      </div>
    );
  }
);
