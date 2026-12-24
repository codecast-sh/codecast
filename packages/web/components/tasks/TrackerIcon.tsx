import { Plug } from "lucide-react";
import { APP_LOOK } from "../../lib/integrations";
import { CODECAST_TRACKER } from "../../lib/taskTracker";
import { trackerName } from "../../lib/trackerLook";
import { LogoMark } from "../Logo";

/** A tracker's mark: codecast's own for its own tasks, the provider's glyph in
 *  its accent for a synced one. `titled` names it on hover, for a row where it
 *  stands without a name beside it. */
export function TrackerIcon({ id, className = "w-3 h-3", titled = false }: { id: string; className?: string; titled?: boolean }) {
  const look = (APP_LOOK as Record<string, (typeof APP_LOOK)[keyof typeof APP_LOOK] | undefined>)[id];
  const Icon = look?.icon ?? Plug;
  return (
    <span className={`inline-flex flex-shrink-0 items-center justify-center ${className}`} title={titled ? trackerName(id) : undefined} data-tracker={id}>
      {id === CODECAST_TRACKER ? <LogoMark size={12} className="w-full h-full" /> : <Icon className="w-full h-full" style={look ? { color: look.accent } : undefined} />}
    </span>
  );
}
