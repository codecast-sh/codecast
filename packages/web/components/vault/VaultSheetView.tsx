// A workbook of the vault as a grid. Where the grid draws only part of the file, the same Download the
// file card has sits beside what it says is missing, so the whole file is one press away.
import { FileWarning } from "lucide-react";
import { Suspense } from "react";
import { LazySheetPreview } from "../sheetPreview/LazySheetPreview";
import { SaveFileButton } from "../sheetPreview/SaveFileButton";
import { FileUnavailable } from "./FileUnavailable";

export function VaultSheetView({ path, title, url, size, onRetry }: { path: string; title: string; url: string | null; size?: number; onRetry: () => void }) {
  return (
    <div className="rounded border border-sol-border/30 overflow-hidden">
      <Suspense fallback={null}>
        <LazySheetPreview
          url={url}
          name={title}
          size={size}
          height="70vh"
          actions={url ? <SaveFileButton url={url} name={title} /> : undefined}
          failure={({ message }) => <FileUnavailable path={path} icon={<FileWarning className="w-8 h-8 text-sol-yellow opacity-70" />} title={message} onRetry={onRetry} />}
        />
      </Suspense>
    </div>
  );
}
