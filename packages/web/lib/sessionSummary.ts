import { doneClaimRefuted } from "@codecast/shared/contracts";
// The single source of truth for "what is this session about?" card text.
//
// idle_summary is the purpose-built one-liner (the AI-generated session-insight
// headline, copied onto the conversation for cheap reads). When it's absent the
// card falls back to the first bullet of `subtitle` — a 2-4 bullet block that's
// too long to show whole. Returns "" when nothing usable exists.
export function sessionCardSummary(s: {
  idle_summary?: string | null;
  subtitle?: string | null;
}): string {
  return (
    s.idle_summary?.trim()
    // Trim before stripping the marker (so "  - x" loses it too) and require
    // whitespace after it (so "**Bold**" isn't mangled). getConversationMeta /
    // getSharedConversationMeta in convex mirror this expression exactly.
    || s.subtitle?.split("\n").find((l) => l.trim())?.trim().replace(/^[-*]\s+/, "")
    || ""
  );
}

// A done pin the settle classifier overruled (shared doneClaimRefuted): the
// final words ask, offer or hand the person an item, so the row files under
// Needs You. The pin's own line would say the work is delivered there, so the
// card carries the classifier's line instead: the action it reads as theirs.
// Null when the pin stands or the classifier wrote no line.
export function overruledDoneLine(s: {
  thread_state_status?: string | null;
  settle_verdict?: string | null;
  idle_summary?: string | null;
}): string | null {
  if (s.thread_state_status !== "done" || !doneClaimRefuted({ settleVerdict: s.settle_verdict })) return null;
  return s.idle_summary?.trim() || null;
}
