"use client";
// One runner job's log: the gzipped tail codecast keeps in file storage (ciVerdicts.log hands out its URL to the team's
// members). The text is fetched on open and held only while the panel shows it: a log is a file, not a row, so it never
// enters the store. Lines that name a failure are marked, and the panel opens at the first of them.
import { useMemo, useRef, useState } from "react";
import { useConvex } from "convex/react";
import { X } from "lucide-react";
import { api as _api } from "@codecast/convex/convex/_generated/api";
import type { CiFailure } from "@codecast/shared/contracts/ciFailures";
import { useWatchEffect } from "../../hooks/useWatchEffect";
import { serverErrorText } from "../../lib/errorCause";
import { KeyCap } from "../KeyCap";

const api = _api as any;

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const FAIL_LINE = /(^|\s)\(fail\)\s|##\[error\]|^\s*error(\[|:)|\bFAIL\b|^\s*✗/;
const MARK_CAP = 400;

async function gunzipText(buf: Uint8Array): Promise<string> {
  if (buf[0] !== 0x1f || buf[1] !== 0x8b) return new TextDecoder().decode(buf);
  const stream = new Blob([buf as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}

type LogState = { text: string | null; error: string | null };

/** Runs of plain lines as one text node each, failure lines as marks: a 2 MB log stays a few hundred nodes. */
function segments(text: string, failing: ReadonlyArray<CiFailure>) {
  const files = failing.map((f) => f.file).filter((f): f is string => !!f);
  const lines = text.replace(ANSI, "").split("\n");
  const out: Array<{ mark: boolean; text: string }> = [];
  let plain: string[] = [];
  let marks = 0;
  for (const line of lines) {
    const hit = marks < MARK_CAP && (FAIL_LINE.test(line) || files.some((f) => line.includes(f)));
    if (!hit) { plain.push(line); continue; }
    if (plain.length) out.push({ mark: false, text: `${plain.join("\n")}\n` });
    plain = [];
    out.push({ mark: true, text: `${line}\n` });
    marks++;
  }
  if (plain.length) out.push({ mark: false, text: plain.join("\n") });
  return { out, marks, lines: lines.length };
}

export function JobLog({ repository, sha, run, job, failing, onClose }: { repository: string; sha: string; run: string; job: string; failing: ReadonlyArray<CiFailure>; onClose: () => void }) {
  const convex = useConvex();
  const [state, setState] = useState<LogState>({ text: null, error: null });
  const body = useRef<HTMLPreElement>(null);
  useWatchEffect(() => {
    let gone = false;
    setState({ text: null, error: null });
    convex.query(api.ciVerdicts.log, { repository, sha, job, name: run })
      .then(async (r: { url: string | null }) => {
        if (!r.url) throw new Error("The runner kept no log for this job.");
        const res = await fetch(r.url);
        if (!res.ok) throw new Error(`The log could not be read (${res.status}).`);
        return gunzipText(new Uint8Array(await res.arrayBuffer()));
      })
      .then((text: string) => { if (!gone) setState({ text, error: null }); })
      .catch((err: unknown) => { if (!gone) setState({ text: null, error: serverErrorText(err) }); });
    return () => { gone = true; };
  }, [convex, repository, sha, run, job]);
  useWatchEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const seg = useMemo(() => (state.text == null ? null : segments(state.text, failing)), [state.text, failing]);
  useWatchEffect(() => {
    const el = body.current;
    if (!el || !seg) return;
    const first = el.querySelector("mark");
    if (first) el.scrollTop = Math.max(0, (first as HTMLElement).offsetTop - 80);
    else el.scrollTop = el.scrollHeight;
  }, [seg]);
  return (
    <section className="ci-log" aria-label={`${job} log`} data-ci-log={job}>
      <header className="ci-log-head">
        <b>{job}</b>
        <span className="ci-dim">{seg ? `${seg.lines.toLocaleString()} lines${seg.marks ? ` · ${seg.marks}${seg.marks === MARK_CAP ? "+" : ""} marked` : ""}` : state.error ? "" : "reading…"}</span>
        <span className="ci-log-end">
          <KeyCap size="xs">Esc</KeyCap>
          <button type="button" className="ci-icon-btn" onClick={onClose} aria-label="Close the log"><X aria-hidden /></button>
        </span>
      </header>
      {state.error ? <p className="ci-log-error" data-ci-log-error>{state.error}</p> : (
        <pre ref={body} className="ci-log-body">
          {seg?.out.map((s, i) => (s.mark ? <mark key={i}>{s.text}</mark> : s.text))}
        </pre>
      )}
    </section>
  );
}
