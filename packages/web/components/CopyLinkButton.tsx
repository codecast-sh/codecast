import { Link2 } from "lucide-react";
import { copyText } from "../lib/copyText";

/** Copies a link and says so with a toast. Stops the press there, so a card
 *  or link around it never opens with it. With children, the words follow the icon. */
export function CopyLinkButton({
  url,
  title = "Copy link",
  className,
  children,
}: {
  url: string;
  title?: string;
  className?: string;
  children?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        void copyText(url, "Link copied");
      }}
      className={className ?? "inline-flex items-center gap-1"}
      title={title}
      aria-label={title}
    >
      <Link2 className="h-3 w-3" />
      {children}
    </button>
  );
}
