// The single source of truth for "what is this session about?" card text.
//
// idle_summary is the purpose-built one-liner (the AI-generated session-insight
// headline, copied onto the conversation for cheap reads). When it's absent the
// card falls back to the first bullet of `subtitle` — a 2-4 bullet block that's
// too long to show whole. Returns "" when nothing usable exists.
//
// A session the settle classifier filed under Needs You says what it needs
// first: that is why the card is there.
export function sessionCardSummary(s: {
  settle_ask?: { text: string } | null;
  idle_summary?: string | null;
  subtitle?: string | null;
}): string {
  return (
    s.settle_ask?.text.trim()
    || s.idle_summary?.trim()
    // Trim before stripping the marker (so "  - x" loses it too) and require
    // whitespace after it (so "**Bold**" isn't mangled). getConversationMeta /
    // getSharedConversationMeta in convex mirror this expression exactly.
    || s.subtitle?.split("\n").find((l) => l.trim())?.trim().replace(/^[-*]\s+/, "")
    || ""
  );
}
