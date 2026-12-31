"use client";
// Words a person changes where they stand (a change's title, its summary): the pencil or a double click opens them (the pencil comes
// with the pointer or the keyboard; on a touch screen with the page's own Edit), Return
// saves the title, Cmd or Ctrl Return the summary, a click away saves either and Escape puts them back. The save paints
// at once (store updateCodeChange) and the server's refusal is said in its own words. A summary saved empty is taken away;
// a title needs words, so an empty one stays open, marked, until it has some or Escape puts the old one back.
import { useRef, useState, type ReactNode } from "react";
import { Pencil } from "lucide-react";
import { useT } from "../../../hooks/useI18n";
import { cn } from "../../../lib/utils";

export function EditableText({ value, label, onSave, multiline = false, className, children }: {
  value: string;
  /** What the pencil does, for a reader who hears it: "Edit the title". */
  label: string;
  onSave: (next: string) => void;
  multiline?: boolean;
  /** The words' own size, on both the words and the box they are edited in. */
  className?: string;
  /** The words as drawn; none, and the pencil carries `label` in words. */
  children?: ReactNode;
}) {
  const t = useT();
  const [draft, setDraft] = useState<string | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);
  // A blur that follows Return or Escape has nothing left to do.
  const settled = useRef(false);
  const open = () => { settled.current = false; setDraft(value); };
  const close = (save: boolean, byKey: boolean) => {
    if (settled.current) return;
    const next = (draft ?? "").trim();
    if (save && !next && !multiline) return;
    settled.current = true;
    if (save && next !== value.trim()) onSave(next);
    setDraft(null);
    if (byKey) requestAnimationFrame(() => pencil.current?.focus());
  };
  if (draft !== null) {
    return (
      <textarea
        autoFocus
        value={draft}
        aria-label={label}
        aria-invalid={(!multiline && !draft.trim()) || undefined}
        rows={multiline ? Math.min(14, Math.max(4, draft.split("\n").length + 1)) : Math.max(1, Math.ceil(draft.length / 60))}
        onFocus={(e) => e.currentTarget.setSelectionRange(draft.length, draft.length)}
        onChange={(e) => setDraft(multiline ? e.target.value : e.target.value.replace(/\n/g, " "))}
        onBlur={() => close(true, false)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(false, true); }
          if (e.key === "Enter" && (!multiline || e.metaKey || e.ctrlKey)) { e.preventDefault(); close(true, true); }
        }}
        className={cn("cho-edit", className)}
        data-change-editing
      />
    );
  }
  return (
    <span className="cho-editable" data-multiline={multiline ? "" : undefined}>
      {children ? <span className="cho-words" onDoubleClick={open}>{children}</span> : null}
      <button ref={pencil} type="button" onClick={open} aria-label={children ? label : undefined} title={children ? label : undefined} className={children ? "cho-icon cho-reveal" : "cho-quiet cho-reveal-touch"} data-change-edit={label}>
        <Pencil aria-hidden />{children ? null : <span>{t(label)}</span>}
      </button>
    </span>
  );
}
