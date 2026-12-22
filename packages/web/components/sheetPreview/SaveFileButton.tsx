// Saves a file under its own name. Where a preview draws only part of a file, this is the way to the rest.
// The address can be on another origin, where the `download` attribute is ignored and the file would save
// under its storage id, so the bytes are fetched and saved from a blob URL.
import { useState } from "react";
import { useT } from "../../hooks/useI18n";

export function SaveFileButton({ url, name, onSave }: { url: string; name: string; onSave?: () => void }) {
  const t = useT();
  const [saving, setSaving] = useState(false);
  const save = async () => {
    setSaving(true);
    onSave?.();
    try {
      const href = URL.createObjectURL(await (await fetch(url)).blob());
      const link = document.createElement("a");
      link.href = href;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(href), 10_000);
    } catch {
      // Falls back to the plain address, which at least opens the file.
      window.open(url, "_blank", "noopener");
    } finally {
      setSaving(false);
    }
  };
  return (
    <button
      type="button"
      onClick={save}
      disabled={saving}
      className="px-2 py-1 rounded text-meta font-medium text-sol-text-muted hover:text-sol-text hover:bg-sol-bg-alt border border-sol-border transition-colors disabled:opacity-50"
      title={t("Save {name}", { name })}
    >
      {saving ? t("Saving…") : t("Download")}
    </button>
  );
}
