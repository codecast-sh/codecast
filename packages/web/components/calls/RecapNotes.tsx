// The recap's deeper half: who held the floor and what the call covered when,
// what was decided beside what was taken on, and the full notes (lib/callNotes
// on the server) folded under them. Every topic, decision and question names
// the transcript lines it came from, and pressing its clock opens them.

import { useMemo, useRef, useState } from "react";
import { Check, ChevronRight, CircleHelp, Copy, FileText, Scale } from "lucide-react";
import { callAnchorKey } from "@codecast/shared/contracts";
import { formatCallTime } from "@codecast/shared/entities";
import type { CallNotes } from "@codecast/shared/contracts/callNotes";
import { copyText } from "../../lib/copyText";
import { CallLinkButton } from "./CallLinkButton";
import { Fold } from "./RoomThreadRows";
import { firstName } from "./speakers";
import { formatSpanClock, formatTopicText, seqClock, talkShare, type SeqClock } from "./recapNotesModel";
import type { TranscriptSegment } from "./transcriptTurnModel";
import "./recapNotes.css";

export type RecapJump = (from: number, to: number) => void;

const TONES = ["--sol-blue", "--sol-cyan", "--sol-green", "--sol-yellow", "--sol-orange", "--sol-magenta", "--sol-violet", "--sol-red"];
const tone = (i: number) => `var(${TONES[i % TONES.length]})`;
// Neighbours on the bar sit far apart on the wheel.
const VOICES = ["text-sol-blue", "text-sol-orange", "text-sol-violet", "text-sol-green", "text-sol-magenta", "text-sol-cyan"];

/** One color per speaker by how much they said, so two voices never share a
 *  hue the way a name hash can. */
function speakerRank(share: ReturnType<typeof talkShare>) {
  const at = new Map(share.map((s, i) => [s.id, i]));
  return (id: string | undefined) => {
    const i = id === undefined ? undefined : at.get(id);
    return i === undefined ? "text-sol-text-muted" : VOICES[i % VOICES.length];
  };
}

function At({ clock, from, to, onJump }: { clock: SeqClock; from?: number; to?: number; onJump?: RecapJump }) {
  const label = formatSpanClock(clock, from, to);
  if (!label || from === undefined) return null;
  const end = to ?? from;
  if (!onJump) return <span className="rn-at">{label}</span>;
  return (
    <button type="button" className="rn-at rn-at-btn" onClick={() => onJump(from, end)} title="Open these lines in the transcript">
      {label}
    </button>
  );
}

/** Who held the floor, and the call's subjects laid along its length. */
export function RecapStrip({ segments, notes, onJump }: { segments: TranscriptSegment[]; notes: CallNotes | null; onJump?: RecapJump }) {
  const share = useMemo(() => talkShare(segments), [segments]);
  const clock = useMemo(() => seqClock(segments), [segments]);
  if (share.length === 0) return null;
  const accent = speakerRank(share);
  const topics = notes?.topics ?? [];
  return (
    <div className="rn-strip">
      {share.length > 1 && (
        <div className="rn-row">
          <span className="rn-row-label">Talk</span>
          <div className="rn-bar">
            {share.map((s) => (
              <span key={s.id} className={`rn-bar-seg ${accent(s.id)}`} style={{ flexGrow: s.words }} title={`${s.name}: ${Math.round(s.share * 100)}%`} />
            ))}
          </div>
          <div className="rn-legend">
            {share.slice(0, 4).map((s) => (
              <span key={s.id} className={accent(s.id)}>
                {firstName(s.name)} <span className="rn-pct">{Math.round(s.share * 100)}%</span>
              </span>
            ))}
          </div>
        </div>
      )}
      {topics.length > 0 && clock.length > 0 && (
        <div className="rn-row">
          <span className="rn-row-label">Topics</span>
          <div className="rn-track">
            {topics.map((t, i) => {
              const a = clock.start(t.from);
              const b = Math.max(clock.end(t.to), a);
              return (
                <button
                  key={i}
                  type="button"
                  className="rn-track-seg"
                  style={{ left: `${(a / clock.length) * 100}%`, width: `max(${((b - a) / clock.length) * 100}%, 6px)`, background: tone(i) }}
                  title={`${i + 1}. ${t.title} · ${formatCallTime(a)}–${formatCallTime(b)}`}
                  onClick={onJump ? () => onJump(t.from, t.to) : undefined}
                >
                  <span>{i + 1}</span>
                </button>
              );
            })}
          </div>
          <span className="rn-length">{formatCallTime(clock.length)}</span>
        </div>
      )}
    </div>
  );
}

export function RecapDecisions({ notes, segments, onJump }: { notes: CallNotes; segments: TranscriptSegment[]; onJump?: RecapJump }) {
  const clock = useMemo(() => seqClock(segments), [segments]);
  if (notes.decisions.length === 0) return null;
  return (
    <div className="rn-block">
      <div className="rt-recap-items-label">
        <Check className="h-3 w-3" /> Decided
      </div>
      <ul className="rn-list">
        {notes.decisions.map((d, i) => (
          <li key={i}>
            <Check className="rn-mark text-sol-green h-3.5 w-3.5" />
            <span>
              {d.text}
              {d.by && <span className="rn-by"> · {d.by}</span>} <At clock={clock} from={d.at} onJump={onJump} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The full notes, folded: the overview, each topic with its stretch of the
 *  call, where people disagreed, what was left open, and the figures said. */
export function RecapFullNotes({
  notes,
  status,
  segments,
  onJump,
  callId,
  focus,
}: {
  notes: CallNotes | null;
  status?: string | null;
  segments: TranscriptSegment[];
  onJump?: RecapJump;
  /** The call the notes belong to: each topic section offers a link to itself. */
  callId?: string;
  /** A link landed on one of the topic sections: the full notes open for it. */
  focus?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  const topicFocus = focus?.startsWith("topic-") ? focus : null;
  if (topicFocus && topicFocus !== openedFor) {
    setOpenedFor(topicFocus);
    setOpen(true);
  }
  const [copiedTopic, setCopiedTopic] = useState<number | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clock = useMemo(() => seqClock(segments), [segments]);
  const accent = speakerRank(useMemo(() => talkShare(segments), [segments]));
  const copyTopic = (i: number, topic: CallNotes["topics"][number]) => {
    void copyText(formatTopicText(topic, formatSpanClock(clock, topic.from, topic.to)), "Section copied");
    setCopiedTopic(i);
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    copiedTimerRef.current = setTimeout(() => setCopiedTopic((cur) => (cur === i ? null : cur)), 1500);
  };
  if (!notes) {
    if (status !== "pending") return null;
    return (
      <p className="rn-pending">
        <FileText className="h-3 w-3" /> Writing the full notes…
      </p>
    );
  }
  const counts = [
    [notes.topics.length, "topic"],
    [notes.disagreements.length, "disagreement"],
    [notes.open_questions.length, "open question"],
    [notes.facts.length, "figure"],
  ] as const;
  return (
    <section className={`rn-full${open ? " rn-full-open" : ""}`}>
      <button type="button" className="rn-full-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronRight className="rt-chevron h-3 w-3" aria-hidden="true" />
        <FileText className="h-3 w-3" />
        <span className="rn-full-title">Full notes</span>
        <span className="rn-full-counts">
          {counts
            .filter(([n]) => n > 0)
            .map(([n, w]) => `${n} ${w}${n === 1 ? "" : "s"}`)
            .join(" · ")}
        </span>
      </button>
      <Fold open={open}>
        <div className="rn-full-body">
          <p className="rn-overview">{notes.overview}</p>

          {notes.topics.length > 0 && (
            <ol className="rn-topics">
              {notes.topics.map((t, i) => {
                const copied = copiedTopic === i;
                return (
                  <li
                    key={i}
                    className="rn-topic group"
                    data-call-anchor={callAnchorKey({ kind: "topic", index: i })}
                    style={{ ["--rn-tone" as string]: tone(i) }}
                  >
                    <div className="rn-topic-head">
                      <span className="rn-topic-n">{i + 1}</span>
                      <span className="rn-topic-title">{t.title}</span>
                      <At clock={clock} from={t.from} to={t.to} onJump={onJump} />
                      <span className="rn-topic-actions">
                        <button
                          type="button"
                          className={`rn-topic-btn${copied ? " rn-topic-btn-copied" : ""}`}
                          title={copied ? "Section copied" : "Copy this section"}
                          aria-label="Copy this section"
                          onClick={(e) => {
                            e.stopPropagation();
                            copyTopic(i, t);
                          }}
                        >
                          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        </button>
                        {callId && (
                          <CallLinkButton
                            callId={callId}
                            anchor={{ kind: "topic", index: i }}
                            title="Copy a link to this section"
                            className="rn-topic-link"
                          />
                        )}
                      </span>
                    </div>
                    <p className="rn-topic-gist">{t.gist}</p>
                    {t.points.length > 0 && (
                      <ul className="rn-points">
                        {t.points.map((p, j) => (
                          <li key={j}>{p}</li>
                        ))}
                      </ul>
                    )}
                  </li>
                );
              })}
            </ol>
          )}

          {notes.disagreements.length > 0 && (
            <div className="rn-block">
              <div className="rt-recap-items-label">
                <Scale className="h-3 w-3" /> Where they differed
              </div>
              {notes.disagreements.map((d, i) => (
                <div key={i} className="rn-split">
                  <div className="rn-split-topic">
                    {d.topic} <At clock={clock} from={d.at} onJump={onJump} />
                  </div>
                  <div className="rn-sides">
                    {d.positions.map((p, j) => {
                      const id = segments.find((s) => firstName(s.speaker_name).toLowerCase() === firstName(p.who).toLowerCase())?.speaker_id;
                      return (
                        <div key={j} className={`rn-side ${accent(id)}`}>
                          <span className="rn-side-who">{p.who}</span>
                          <span className="rn-side-view">{p.view}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          )}

          {notes.open_questions.length > 0 && (
            <div className="rn-block">
              <div className="rt-recap-items-label">
                <CircleHelp className="h-3 w-3" /> Still open
              </div>
              <ul className="rn-list">
                {notes.open_questions.map((q, i) => (
                  <li key={i}>
                    <CircleHelp className="rn-mark text-sol-yellow h-3.5 w-3.5" />
                    <span>
                      {q.text}
                      {q.raised_by && <span className="rn-by"> · {q.raised_by}</span>} <At clock={clock} from={q.at} onJump={onJump} />
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {notes.facts.length > 0 && (
            <div className="rn-block">
              <div className="rt-recap-items-label">By the numbers</div>
              <div className="rn-facts">
                {notes.facts.map((f, i) => {
                  const body = (
                    <>
                      <span className="rn-fact-value">{f.value}</span>
                      <span className="rn-fact-label">{f.label}</span>
                    </>
                  );
                  return onJump && f.at !== undefined ? (
                    <button key={i} type="button" className="rn-fact" onClick={() => onJump(f.at!, f.at!)} title={`Said at ${formatCallTime(clock.start(f.at))}`}>
                      {body}
                    </button>
                  ) : (
                    <div key={i} className="rn-fact">
                      {body}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </Fold>
    </section>
  );
}
