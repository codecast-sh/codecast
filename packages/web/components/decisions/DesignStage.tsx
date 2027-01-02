"use client";

import { useCallback, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, Fingerprint, Info, Play } from "lucide-react";
import { designOptionName, designOptions, designScreen, designTiles, type DesignShot } from "@codecast/shared/contracts/designCard";
import { useTrackedStore, type SessionDecisionItem, type DecisionOption } from "../../store/inboxStore";
import { usePageInfo } from "../../hooks/usePageInfo";
import { useT } from "../../hooks/useI18n";
import { KeyCap } from "../KeyCap";
import { PictureImg } from "../ClosedPicture";
import { PageThumb } from "../PageThumb";
import { MarkdownRenderer } from "../tools/MarkdownRenderer";
import { DecisionOptionRow } from "./DecisionOptionList";
import { DesignViewer } from "./DesignViewer";
import { useDesignFit } from "./useDesignFit";
import "./designStage.css";

// A design card's pictures (contracts/designCard): what the person came to
// look at, straight under the question, as large as the pane holds with their
// answers in view (useDesignFit). Several
// designed options are versions to pick from, side by side with their pick
// button under each; one is a design to ship or not, its shots together and
// its answers in the card's foot. Presentational: who may pick, what holds an
// option and what a pick does come from the answer controls.

export type DesignDecision = Pick<SessionDecisionItem, "options" | "status"> & { _id?: string; today_shots?: readonly DesignShot[] | null };

/** What pressing an option does here, and how the option stands. Absent where the decision is only read. */
export type DesignPick = {
  onPick: (index: number) => void;
  /** Digits answer on this surface, so the numbers draw as keys. */
  keys?: boolean;
  /** Why an option cannot be pressed now. */
  held?: (index: number) => string | undefined;
  gated?: (index: number) => boolean;
  confirming?: number | null;
  /** Picking ticks an option, and a submit sends the ticks (a multi). */
  toggles?: boolean;
  tags?: (index: number) => ReactNode;
};

/** A picture's width over its height, when its size is known. */
const ratioOf = (s: DesignShot | undefined): number | undefined => (s?.width && s.height ? s.width / s.height : undefined);
/** A page's thumbnail, and a picture whose size is not known yet. */
const PAGE_RATIO = 1200 / 630;

type Start = { option: number | null; nth: number; live: boolean };

export function DesignStage({ decision, pick, chosen }: { decision: DesignDecision; pick?: DesignPick; chosen?: ReadonlySet<number> }) {
  const designed = useMemo(() => designOptions(decision), [decision]);
  const [start, setStart] = useState<Start | null>(null);
  const t = useT();
  const close = useCallback(() => setStart(null), []);
  const versions = designed.length > 1;
  const settled = !pick && !!chosen?.size;
  // How it looks today, in place of every new screen that has one.
  const [today, setToday] = useState(false);
  const before = !!decision.today_shots?.length;
  const stage = useRef<HTMLDivElement>(null);
  const ratios = useMemo(() => designed.flatMap((i) => Array.from({ length: versions ? 1 : Math.max(1, decision.options[i]!.shots?.length ?? 0) }, (_, nth) => ratioOf(designScreen(decision, i, nth, false).size) ?? PAGE_RATIO)), [decision, designed, versions]);
  useDesignFit(stage, { ratios, versions });
  const view = (option: number) => (nth: number, live: boolean, today = false) => setStart({ option: today ? null : option, nth, live });
  return (
    <>
      <div ref={stage} className="design-stage" data-design-stage={versions ? "versions" : "one"} style={{ "--design-widest": Math.max(...ratios) } as CSSProperties}>
      <div className="design-row" data-row={versions ? "versions" : "one"}>
        {versions ? designed.map((i) => {
          const o = decision.options[i]!;
          const on = !!chosen?.has(i);
          return (
            <div key={i} className="design-version" data-design-option={i} data-picked={on ? "true" : "false"} data-faded={settled && !on ? "" : undefined}>
              <Shot decision={decision} index={i} nth={0} today={today} onView={view(i)} />
              {pick
                ? <PickButton index={i} option={o} pick={pick} on={on} />
                : <div className="design-pick" data-on={on ? "" : undefined}><PickFace index={i} option={o} on={on} /></div>}
              {(o.shots?.length ?? 0) > 1 && (
                <div className="design-more">
                  {o.shots!.slice(1).map((s, k) => <MoreShot key={k} size={s} shot={designScreen(decision, i, k + 1, today).shot} onView={() => view(i)(k + 1, false, today)} />)}
                </div>
              )}
            </div>
          );
        }) : designed.map((i) => {
          const o = decision.options[i]!;
          return Array.from({ length: Math.max(1, o.shots?.length ?? 0) }, (_, nth) => (
            <div key={`${i}:${nth}`} className="design-screen" data-design-option={i}>
              <Shot decision={decision} index={i} nth={nth} today={today} onView={view(i)} />
            </div>
          ));
        })}
      </div>
      {before && (
        <div className="design-flip" role="group" aria-label={t("Compare with today")}>
          <button type="button" aria-pressed={today} onClick={() => setToday(true)}>{t("Today")}</button>
          <button type="button" aria-pressed={!today} onClick={() => setToday(false)}>{t("New")}</button>
        </div>
      )}
      </div>
      {start && <DesignViewer decision={decision} start={start} pick={pick} chosen={chosen} onClose={close} />}
    </>
  );
}

/** One screen of an option, as it would be or as it looks today (designScreen). */
function Shot({ decision, index, nth, today, onView }: { decision: DesignDecision; index: number; nth: number; today: boolean; onView: (nth: number, live: boolean, today?: boolean) => void }) {
  const t = useT();
  const option = decision.options[index]!;
  const { shot, page, absent, size } = designScreen(decision, index, nth, today);
  // A shot whose size the card does not carry takes its place once it is read.
  const [measured, setMeasured] = useState<number>();
  const ratio = ratioOf(size) ?? measured ?? PAGE_RATIO;
  const shape = { aspectRatio: ratio, "--design-ratio": ratio } as CSSProperties;
  const name = shot?.alt || designOptionName(option);
  if (absent) return <div className="design-shot design-absent" style={shape} data-design-absent>{t("Not there today")}</div>;
  return (
    <div className="design-shot" style={shape}>
      <button type="button" className="design-shot-open" onClick={() => onView(nth, !shot, today)} aria-label={t("Open {name} full size", { name })} data-design-open={nth}>
        {shot
          ? <PictureImg src={shot.src} alt={shot.alt} onLoad={shot === size && !shot.width ? (e) => { const { naturalWidth: w, naturalHeight: h } = e.currentTarget; if (w && h) setMeasured(w / h); } : undefined} />
          : page && <PrototypeThumb slug={page} decisionId={decision._id} title={name} />}
      </button>
      {page && (
        <button type="button" className="design-try" onClick={() => onView(nth, true)} aria-label={t("Try {name}", { name: designOptionName(option) })} title={t("Try it")} data-design-try>
          <Play aria-hidden fill="currentColor" />
        </button>
      )}
    </div>
  );
}

function MoreShot({ shot, size, onView }: { shot?: DesignShot; size: DesignShot; onView: () => void }) {
  const t = useT();
  if (!shot) return null;
  return (
    <button type="button" onClick={onView} title={shot.label ?? shot.alt} aria-label={t("Open {name} full size", { name: shot.alt })} style={{ aspectRatio: ratioOf(size) ?? 1.6 }}>
      <PictureImg src={shot.src} alt={shot.alt} small />
    </button>
  );
}

function PrototypeThumb({ slug, decisionId, title }: { slug: string; decisionId?: string; title: string }) {
  const s = useTrackedStore([(st) => (st as any).artifacts?.[slug]?.version, (st) => (st as any).artifacts?.[slug]?.has_thumb]);
  const row = (s as any).artifacts?.[slug] as { version?: number; has_thumb?: boolean; has_password?: boolean; email_gate?: boolean } | undefined;
  const { info, keys, ready, error } = usePageInfo(slug, decisionId);
  if (!row && !info && !ready && !error) return null;
  return (
    <PageThumb
      slug={slug}
      version={row?.version ?? info?.version ?? 0}
      hasThumb={row?.has_thumb}
      gated={!!info?.gated || !!row?.has_password || !!row?.email_gate}
      keys={keys}
      title={title}
      fallback={<span className="design-glyph">{"</>"}</span>}
    />
  );
}

function PickFace({ index, option, on, pick }: { index: number; option: DecisionOption; on: boolean; pick?: DesignPick }) {
  const held = pick?.held?.(index);
  const sub = held ?? option.description;
  return (
    <>
      {on ? <span className="design-pick-mark"><Check aria-hidden /></span> : pick?.keys && index < 9 ? <KeyCap>{String(index + 1)}</KeyCap> : <span className="design-pick-mark">{index + 1}</span>}
      <span className="design-pick-words">
        <span className="design-pick-label">{designOptionName(option)}{pick?.tags?.(index)}</span>
        {sub && <span className="design-pick-sub">{sub}</span>}
      </span>
      {pick?.gated?.(index) && !held && <Fingerprint aria-hidden className={`design-pick-gate${pick.confirming === index ? " animate-pulse" : ""}`} />}
    </>
  );
}

/** The press that answers with an option (or ticks it): under its picture, in the card's foot, or in the viewer. */
export function PickButton({ index, option, pick, on = false, filled = false }: { index: number; option: DecisionOption; pick: DesignPick; on?: boolean; filled?: boolean }) {
  const held = pick.held?.(index);
  return (
    <button
      type="button"
      className="design-pick"
      onClick={() => pick.onPick(index)}
      disabled={!!held}
      title={held ?? option.description}
      aria-pressed={pick.toggles ? on : undefined}
      aria-busy={pick.confirming === index || undefined}
      data-option-answer={index}
      data-on={on ? "" : undefined}
      data-filled={filled ? "" : undefined}
    >
      <PickFace index={index} option={option} on={on} pick={pick} />
    </button>
  );
}

/** The top of a design card: its question, and the words behind one icon so nothing stands between the question and
 *  the pictures. An option that says more than its label (a body, a cost, a link) says it there too. */
export function DesignHead({ children, words, options }: { children: ReactNode; words?: string | null; options: DecisionOption[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const detailed = options.flatMap((o, i) => (o.body_md || o.cost || o.risk || o.evidence?.length ? [[o, i] as const] : []));
  const more = !!words?.trim() || detailed.length > 0;
  return (
    <div data-design-head>
      <div className="design-head">
        <div className="min-w-0 flex-1">{children}</div>
        {more && (
          <button type="button" className="design-info" aria-expanded={open} aria-label={t("Background")} title={t("Background")} onClick={() => setOpen((v) => !v)}>
            <Info aria-hidden />
          </button>
        )}
      </div>
      {more && open && (
        <div className="design-words decision-body" data-design-words>
          {words?.trim() && <MarkdownRenderer content={words} />}
          {detailed.map(([o, i]) => <div key={i} className="mt-2"><DecisionOptionRow option={o} position={i} compact /></div>)}
        </div>
      )}
    </div>
  );
}

/** The designs in a row where the card itself is folded: each version, or each screen of one design, with its name. A
 *  press opens it full size, where it can be picked. */
export function DesignStrip({ decision, pick }: { decision: DesignDecision; pick?: DesignPick }) {
  const t = useT();
  const [start, setStart] = useState<Start | null>(null);
  const close = useCallback(() => setStart(null), []);
  return (
    <>
      <div className="design-strip" data-design-strip>
        {designTiles(decision).map(({ option, nth, shot, page, name }) => (
          <button type="button" key={`${option}:${nth}`} className="design-tile" style={{ "--design-ratio": ratioOf(shot) ?? PAGE_RATIO } as CSSProperties} onClick={() => setStart({ option, nth, live: !shot })} aria-label={t("Open {name} full size", { name })} data-design-tile={option}>
            <span className="design-tile-picture">{shot ? <PictureImg src={shot.src} alt={shot.alt} small /> : page && <PrototypeThumb slug={page} decisionId={decision._id} title={name} />}</span>
            <span className="design-tile-name">{name}</span>
          </button>
        ))}
      </div>
      {start && <DesignViewer decision={decision} start={start} pick={pick} onClose={close} />}
    </>
  );
}
