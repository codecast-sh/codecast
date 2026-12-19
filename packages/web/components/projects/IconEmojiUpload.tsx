"use client";
// The emoji field, Upload and the way back to the default that every icon
// picker offers beside the glyph strip: a project's (ProjectIconPicker) and a
// repo's (RepoIconPicker). Each pick is handed over as an icon string
// (`emoji:...`, `img:<storageId>`, "" for the default); the caller writes it.
// An upload is the one wait, because the write needs the stored file's id.
import { useState } from "react";
import { useConvex } from "convex/react";
import { toast } from "sonner";
import { ImagePlus } from "lucide-react";
import { firstProjectEmoji, PROJECT_ICON_IMAGE_TYPES } from "@codecast/shared/contracts/projectIcon";
import { Input } from "../ui/input";
import { useT } from "../../hooks/useI18n";
import { browserIconFileDeps, prepareProjectIconFile } from "../../lib/projectIconFile";
import { uploadBlobToStorage } from "../../lib/uploadBlob";

export function IconEmojiUpload({ onPick, onDefault, defaultLabel, showDefault }: {
  onPick: (icon: string) => void;
  onDefault: () => void;
  defaultLabel: string;
  showDefault: boolean;
}) {
  const t = useT();
  const convex = useConvex();
  const [emoji, setEmoji] = useState("");
  const [uploading, setUploading] = useState(false);

  const saveEmoji = () => {
    const found = firstProjectEmoji(emoji);
    if (!found) return;
    onPick(`emoji:${found}`);
    setEmoji("");
  };
  const upload = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const prepared = await prepareProjectIconFile(file, browserIconFileDeps);
      if (!prepared.ok) { toast.error(prepared.error); return; }
      const storageId = await uploadBlobToStorage(convex, prepared.blob, prepared.type);
      if (!storageId) { toast.error(t("The upload failed")); return; }
      onPick(`img:${storageId}`);
    } finally {
      setUploading(false);
    }
  };

  return (
    <div className="flex items-center gap-2">
      <Input
        aria-label={t("Emoji")}
        value={emoji}
        onChange={(e) => setEmoji(e.target.value)}
        onBlur={saveEmoji}
        onKeyDown={(e) => { if (e.key === "Enter") saveEmoji(); }}
        placeholder={t("Emoji")}
        maxLength={16}
        className="h-7 w-20 bg-transparent px-2 text-meta border-sol-border"
      />
      <label className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-meta text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
        <ImagePlus className="h-3.5 w-3.5" aria-hidden />
        {uploading ? t("Uploading") : t("Upload")}
        <input
          type="file"
          hidden
          disabled={uploading}
          accept={[...PROJECT_ICON_IMAGE_TYPES, "image/svg+xml"].join(",")}
          onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; void upload(file); }}
        />
      </label>
      {showDefault && (
        <button type="button" onClick={onDefault} className="ml-auto h-7 rounded-md px-2 text-meta text-sol-text-muted hover:bg-sol-bg-alt hover:text-sol-text">
          {defaultLabel}
        </button>
      )}
    </div>
  );
}
