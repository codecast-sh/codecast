// Saves a file under its own name (lib/saveFile). Where a preview draws only part of a file, this is the way to
// the rest. When the address does not answer with the file, the button says it failed.
import { useState } from "react";
import { useT } from "../../hooks/useI18n";
import { saveFromUrl, type SaveSource } from "../../lib/saveFile";

export function SaveFileButton({ url, name, onSave }: { url: SaveSource; name: string; onSave?: () => void }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const save = async () => {
    setState("saving");
    onSave?.();
    setState((await saveFromUrl(url, name)) === "failed" ? "failed" : "idle");
  };
  return (
    <button
      type="button"
      onClick={save}
      disabled={state === "saving"}
      className={`px-2 py-1 rounded text-meta font-medium hover:bg-sol-bg-alt border border-sol-border transition-colors disabled:opacity-50 ${state === "failed" ? "text-sol-red" : "text-sol-text-muted hover:text-sol-text"}`}
      title={t("Save {name}", { name })}
    >
      {state === "saving" ? t("Saving…") : state === "failed" ? t("Couldn't download. Try again") : t("Download")}
    </button>
  );
}
