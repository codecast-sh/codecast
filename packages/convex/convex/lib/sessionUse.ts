import { ANALYSIS_CAPS } from "./orgAnalysisCaps";

// ── Measured use: what a long running session spends in a week ─────────────
// A seated session's daily limit must never stop work that runs today, so the
// analyzer needs what the session spends now, not a guess: three Union samples
// set the same session's limit at 300,000 to 1,000,000 tokens a day and the
// letter's cost line moved with it (2026-09-21). The unit is the one the role
// caps count, input plus output tokens (messages.rollUpUsage), over the
// session's messages of the last week. The row says how many days the figure
// covers: usage on messages exists only from 2026-09-13, a session younger
// than the week covers fewer days, and a session read at the cap covers the
// days its newest rows span. A session whose messages carry no usage block
// (another backend, older rows) is not counted, and the analyzer keeps the
// default limit as provisional rather than sizing on nothing.
export const SESSION_USE_DAYS = 7;
export const USAGE_RECORDED_SINCE = Date.UTC(2026, 8, 13);
export type SessionUse = { days: number; tokens: number; calls: number; per_day: { tokens: number; calls: number }; counted: boolean; messages_read: number; truncated: boolean };
type UsageMessage = { timestamp?: number; usage?: { input_tokens?: number; output_tokens?: number } | null };
export function sessionUseOf(rows: UsageMessage[], startedAt: number, now: number, cap: number = ANALYSIS_CAPS.use_messages_per_session): SessionUse {
  const D = 24 * 60 * 60 * 1000;
  let tokens = 0, calls = 0, oldest = now;
  for (const m of rows) {
    if (m.timestamp !== undefined && m.timestamp < oldest) oldest = m.timestamp;
    if (!m.usage) continue;
    calls++;
    tokens += (m.usage.input_tokens || 0) + (m.usage.output_tokens || 0);
  }
  const truncated = rows.length >= cap;
  const covered = truncated ? now - oldest : now - Math.max(startedAt, USAGE_RECORDED_SINCE, now - SESSION_USE_DAYS * D);
  const days = Math.max(1, Math.min(SESSION_USE_DAYS, Math.ceil(covered / D)));
  return { days, tokens, calls, per_day: { tokens: Math.round(tokens / days), calls: Math.round((calls / days) * 10) / 10 }, counted: calls > 0, messages_read: rows.length, truncated };
}
