import { useState } from "react";
import { AppWindow, Eye, Move, X } from "lucide-react";
import { useMountEffect } from "../../hooks/useMountEffect";
import { useT } from "../../hooks/useI18n";
import {
  agentBoxClose,
  agentBoxLook,
  agentBoxOpenGrant,
  agentBoxTarget,
  onAgentBoxTarget,
  type AgentBoxGrant,
  type AgentBoxTarget,
} from "../../lib/desktopAgentBox";
import "../agentDock/agentDock.css";
import "./agentBox.css";

type Failure = { error: "permission"; grant: AgentBoxGrant } | { error: "locked" | "gone" | "helper" };

const failureLabel = (f: Failure) =>
  f.error === "permission"
    ? f.grant === "accessibility" ? "Accessibility access is off" : "Screen access is off"
    : { locked: "The screen is locked", gone: "No window under the box", helper: "Couldn't see it" }[f.error];

// A window picture takes ~150 ms; the looking state stays at least this long
// so a capture is always seen, never a flicker.
const LOOK_SEEN_MS = 500;

const noDrag = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

// The floating agent box (main.js "The agent box"). Drag it onto a window and
// it names that window; Look takes a picture of that one window and opens a
// new session holding it. The whole box is the drag handle, except its two
// buttons.
export function AgentBox() {
  const t = useT();
  const [target, setTarget] = useState<AgentBoxTarget | null>(null);
  const [looking, setLooking] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  useMountEffect(() => {
    void agentBoxTarget().then(setTarget);
    return onAgentBoxTarget((next) => {
      setTarget(next);
      setFailure(null);
    });
  });

  const look = async () => {
    setLooking(true);
    setFailure(null);
    const [r] = await Promise.all([agentBoxLook(), new Promise((done) => setTimeout(done, LOOK_SEEN_MS))]);
    setLooking(false);
    // "changed": another window came up under the box; it now names that one, and Look again takes it.
    if ("error" in r && r.error !== "busy" && r.error !== "changed") {
      setFailure(r as Failure);
      if (r.error === "gone") setTarget(null);
    }
  };

  return (
    <div
      className="agent-box dock-glass flex h-full w-full items-center gap-2.5 rounded-2xl pl-3 pr-2 text-meta text-white/90"
      data-looking={looking || undefined}
      style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
    >
      <span className="agent-box-lens flex h-8 w-8 shrink-0 items-center justify-center rounded-full">
        {looking ? <span className="agent-box-rec" /> : target ? <AppWindow className="h-4 w-4" /> : <Move className="h-4 w-4 text-white/50" />}
      </span>
      <div className="min-w-0 flex-1 leading-tight" data-agent-box-label>
        {looking ? (
          <div className="truncate font-medium text-[#ff8a7a]">{t("Looking at {app}…", { app: target?.app ?? "" })}</div>
        ) : failure ? (
          <div className="truncate font-medium text-[#ffb36b]">{t(failureLabel(failure))}</div>
        ) : target ? (
          <>
            <div className="truncate font-medium">{target.app}</div>
            {target.title && <div className="truncate text-meta text-white/50">{target.title}</div>}
          </>
        ) : (
          <div className="truncate text-white/60">{t("Drag onto a window")}</div>
        )}
      </div>
      {failure?.error === "permission" ? (
        <button type="button" style={noDrag} className="agent-box-btn" onClick={() => agentBoxOpenGrant(failure.grant)} data-agent-box-allow>
          {t("Allow")}
        </button>
      ) : (
        target && !looking && (
          <button type="button" style={noDrag} className="agent-box-btn" onClick={() => void look()} data-agent-box-look>
            <Eye className="h-3.5 w-3.5" />
            {t("Look")}
          </button>
        )
      )}
      <button
        type="button"
        style={noDrag}
        aria-label={t("Close the agent box")}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-white/40 hover:bg-white/10 hover:text-white/80"
        onClick={agentBoxClose}
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}
