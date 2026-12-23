// Saves a file under its own name. Where a preview draws only part of a file, this is the way to the rest.
// The address can be on another origin, where the `download` attribute is ignored and the file would save
// under its storage id, so the bytes are fetched and saved from a blob URL. An answer that is not the file
// (a refusal, an expired address) is never saved under the file's name: the button says it failed.
import { useState } from "react";
import { useT } from "../../hooks/useI18n";

/** The address to save from, or a way to get a current one at the moment of the press (an address that carries a capability expires). */
export type SaveSource = string | (() => string | null | Promise<string | null>);

class NotTheFile extends Error {}

export function SaveFileButton({ url, name, onSave }: { url: SaveSource; name: string; onSave?: () => void }) {
  const t = useT();
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const save = async () => {
    setState("saving");
    onSave?.();
    let href: string | null = null;
    try {
      href = typeof url === "function" ? await url() : url;
      if (!href) throw new NotTheFile();
      const response = await fetch(href);
      if (!response.ok) throw new NotTheFile();
      const blobUrl = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = blobUrl;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
      setState("idle");
    } catch (error) {
      if (error instanceof NotTheFile || !href) {
        setState("failed");
        return;
      }
      // The bytes could not be fetched from here (another origin may refuse): the plain address at least opens the file.
      window.open(href, "_blank", "noopener");
      setState("idle");
    }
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
