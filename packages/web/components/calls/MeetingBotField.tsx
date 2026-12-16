import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { Bot, ChevronRight, X } from "lucide-react";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { sendBotToMeeting } from "../../lib/meetingBots";
import { useInboxStore } from "../../store/inboxStore";
import { useMeetingBots, useMeetingBotsSentToday } from "../../hooks/useMeetingBots";
import { SwitchReview } from "../consequential/ConsequentialSwitch";
import { meetingBotLedger } from "../consequential/meetingBotLedger";
import { MeetingCalendarList } from "./MeetingCalendarList";
import { MEETING_BOT_FINAL, type MeetingBot, type MeetingBotStatus } from "../../store/meetingBotsSlice";

// A Recall.ai bot sent to a meeting on another platform (convex meetingBots.ts).
// The field takes the link; under it, one row per bot still on its way in or
// in the meeting, and the ones that stopped in the last hour so a refusal is
// seen. Once recording, the bot's meeting is an ordinary call: its row opens it.

const STATUS: Record<MeetingBotStatus, { words: string; tone: string }> = {
  requested: { words: "Sending", tone: "text-sol-text-dim" },
  scheduled: { words: "Scheduled", tone: "text-sol-text-muted" },
  joining: { words: "Joining", tone: "text-sol-cyan" },
  waiting_room: { words: "Waiting room", tone: "text-sol-yellow" },
  in_call: { words: "In the call", tone: "text-sol-cyan" },
  recording: { words: "Recording", tone: "text-sol-green" },
  ended: { words: "Ended", tone: "text-sol-text-dim" },
  failed: { words: "Failed", tone: "text-sol-red" },
  cancelled: { words: "Removed", tone: "text-sol-text-dim" },
};

/** The meeting's platform, or the link's host while the server has not named it. */
function platformOf(bot: MeetingBot): string {
  if (bot.platform_name) return bot.platform_name;
  try {
    return new URL(bot.meeting_url).host.replace(/^www\./, "");
  } catch {
    return "Meeting";
  }
}

function MeetingBotRow({ bot }: { bot: MeetingBot }) {
  const cancel = useInboxStore((s) => s.cancelMeetingBot);
  const status = STATUS[bot.status] ?? STATUS.requested;
  const going = !MEETING_BOT_FINAL.has(bot.status);
  const when = bot.status === "scheduled" && bot.join_at
    ? new Date(bot.join_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : null;
  const body = (
    <>
      <Bot className="h-3 w-3 shrink-0 text-sol-text-dim" aria-hidden="true" />
      <span className="min-w-0 shrink truncate text-sol-text" title={bot.meeting_url}>{platformOf(bot)}</span>
      <span className={`flex min-w-0 flex-1 items-center gap-1.5 ${status.tone}`}>
        {bot.status === "recording" && (
          <span className="relative inline-flex h-1.5 w-1.5 shrink-0 rounded-full bg-sol-green ring-2 ring-sol-green/25" aria-hidden="true" />
        )}
        <span className="truncate" title={bot.status_words ?? undefined}>
          {status.words}
          {when && ` ${when}`}
          {bot.status === "failed" && bot.status_words && <span className="text-sol-red/80"> · {bot.status_words}</span>}
        </span>
      </span>
    </>
  );
  return (
    <li className="flex items-center gap-1.5 text-meta" data-meeting-bot={bot.status}>
      {bot.transcript_id ? (
        <Link href={`/calls/${bot.transcript_id}`} className="flex min-w-0 flex-1 items-center gap-1.5 rounded hover:underline">
          {body}
        </Link>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-1.5">{body}</span>
      )}
      {going && bot.meet_id && (
        <button
          type="button"
          onClick={() => cancel(bot.meet_id)}
          title="Remove the bot from the meeting"
          aria-label="Remove the bot from the meeting"
          className="shrink-0 rounded p-0.5 text-sol-text-dim transition-colors hover:bg-sol-bg-alt hover:text-sol-red"
        >
          <X className="h-3 w-3" />
        </button>
      )}
    </li>
  );
}

/** Bots worth unfolding the section for: one going into or in a meeting, and
 *  a refusal. A calendar bot sits "scheduled" a day ahead of every meeting
 *  Join all covers, so a scheduled bot never opens it. */
const NEEDS_A_LOOK = new Set<MeetingBotStatus>(["joining", "waiting_room", "in_call", "recording", "failed"]);

/** The Calls page's meeting section: the link field with the bots it sent,
 *  and the calendar's meetings. It stays folded to its heading until opened,
 *  unless a bot is joining, in a meeting or refused, or it was opened as
 *  /calls?bot=1 (the palette and New menu's "Send a bot to a meeting"), where
 *  it opens and takes the cursor. */
export function MeetingBotsSection() {
  const asked = useSearchParams()?.get("bot") === "1";
  const live = useMeetingBots().filter((b) => NEEDS_A_LOOK.has(b.status));
  const [chosen, setChosen] = useState<boolean | null>(null);
  // Once it opens by itself it stays open until the person folds it, so a bot
  // that fails or ends while they watch keeps its row on screen.
  if (chosen === null && (asked || live.length > 0)) setChosen(true);
  const open = chosen ?? (asked || live.length > 0);
  const lead = live[0] ? STATUS[live[0].status] : null;
  return (
    <section className="mt-3 border-t border-sol-border/20 pt-2.5" aria-label="Meetings">
      <button
        type="button"
        onClick={() => setChosen(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-mark font-medium uppercase tracking-wide text-sol-text-dim transition-colors hover:text-sol-text"
      >
        <Bot className="h-3 w-3" aria-hidden="true" />
        <span className="flex-1 text-left">Meetings</span>
        {!open && lead && <span className={`normal-case tracking-normal ${lead.tone}`}>{lead.words}</span>}
        <ChevronRight className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true" />
      </button>
      {open && (
        <>
          <MeetingBotField />
          <MeetingCalendarList />
        </>
      )}
    </section>
  );
}

/** "Meeting link" with Send bot, and the bots it sent. Send bot opens the
 *  review (a bot is paid for by the minute); its confirm sends. A link handed
 *  over as /calls?bot=1&link=<url> (the palette, the New menu) fills the field
 *  and opens the same review. */
export function MeetingBotField() {
  const [link, setLink] = useState("");
  const [reviewing, setReviewing] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const params = useSearchParams();
  const asked = params?.get("bot") === "1";
  const handed = asked ? params?.get("link")?.trim() || null : null;
  useWatchEffect(() => {
    if (handed) {
      setLink(handed);
      setReviewing(handed);
      // Read once: a reload or a return to the page does not ask again.
      const u = new URL(window.location.href);
      u.searchParams.delete("link");
      window.history.replaceState(window.history.state, "", u.toString());
    } else if (asked) inputRef.current?.focus();
  }, [asked, handed]);
  const bots = useMeetingBots();
  const sentToday = useMeetingBotsSentToday();
  const send = (url: string) => {
    setReviewing(null);
    setLink("");
    sendBotToMeeting(url, () => setLink((now) => now || url));
  };
  return (
    <div className="mt-2.5">
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault();
          const url = link.trim();
          if (url) setReviewing(url);
        }}
      >
        <input
          ref={inputRef}
          type="text"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="Zoom, Meet or Teams link"
          aria-label="Meeting link"
          className="min-w-0 flex-1 rounded-md border border-sol-border/40 bg-sol-bg px-2 py-1.5 text-xs text-sol-text placeholder:text-sol-text-dim focus:border-sol-cyan/60 focus:outline-none"
        />
        <button
          type="submit"
          disabled={!link.trim()}
          title="A bot joins the meeting and transcribes it into a call here"
          className="flex shrink-0 items-center gap-1.5 rounded-md bg-sol-cyan/15 px-2.5 py-1.5 text-xs font-medium text-sol-cyan transition-colors hover:bg-sol-cyan/25 disabled:opacity-40 disabled:hover:bg-sol-cyan/15"
        >
          <Bot className="h-3.5 w-3.5" />
          Send bot
        </button>
      </form>
      {reviewing && (
        <SwitchReview ledger={meetingBotLedger({ url: reviewing, sentToday })} onClose={() => setReviewing(null)} onConfirm={() => send(reviewing)} />
      )}
      {bots.length > 0 && (
        <ul className="mt-2 flex flex-col gap-1.5">
          {bots.map((b) => <MeetingBotRow key={b._id} bot={b} />)}
        </ul>
      )}
    </div>
  );
}
