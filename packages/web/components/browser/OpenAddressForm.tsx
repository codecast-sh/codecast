"use client";
// An address to open in the agent's browser, as its session, for when the
// agent's tab is gone and no page address is known to bring back. The open
// itself is the hook's reopen (useBrowserTabActions), so it takes the same
// path as a reopen of a known page. Uncontrolled: a keystroke renders nothing.

import { useState } from "react";
import { typedPageUrl } from "../../hooks/useBrowserTabActions";

export function OpenAddressForm({
  onOpen,
  busy,
  autoFocus,
  className = "",
}: {
  onOpen: (url: string) => void;
  busy?: boolean;
  autoFocus?: boolean;
  className?: string;
}) {
  const [invalid, setInvalid] = useState(false);
  return (
    <form
      className={`inline-flex items-center gap-1 ${className}`}
      onClick={(e) => e.stopPropagation()}
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        const typed = new FormData(e.currentTarget).get("address");
        const url = typedPageUrl(typeof typed === "string" ? typed : "");
        setInvalid(!url);
        if (url) onOpen(url);
      }}
    >
      <input
        name="address"
        type="text"
        inputMode="url"
        autoFocus={autoFocus}
        placeholder="address to open"
        aria-label="Address to open in the agent's browser"
        aria-invalid={invalid}
        disabled={busy}
        onChange={invalid ? () => setInvalid(false) : undefined}
        className={`w-44 px-1.5 py-0.5 rounded border bg-sol-bg text-meta font-mono text-sol-text outline-none focus:border-sol-cyan/60 ${
          invalid ? "border-sol-red/60" : "border-sol-border/60"
        }`}
      />
      <button
        type="submit"
        disabled={busy}
        className="px-2 py-0.5 rounded border border-sol-cyan/40 text-meta text-sol-cyan hover:border-sol-cyan hover:bg-sol-cyan/10 transition-colors disabled:opacity-60"
      >
        {busy ? "opening…" : "open"}
      </button>
    </form>
  );
}
