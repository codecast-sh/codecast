import { opencodeStoreNote } from "@codecast/shared/contracts/opencodeProfile";
import { useT } from "../../hooks/useI18n";

// An OpenCode store on this machine that this codecast cannot read. The words and the rule for showing them are
// shared with the phone (opencodeStoreNote). It is not a daemon state, so it sits beside the freeze line, not in it.
// It wraps: the action ("update codecast") comes last, and a truncated line at phone width cuts exactly that.
export function DeviceOpencodeLine({ d }: { d: { online: boolean; opencode_store_unreadable?: boolean; update_available?: string } }) {
  const t = useT();
  const note = opencodeStoreNote(d);
  if (!note) return null;
  return <div className="mt-1 text-meta font-mono break-words text-sol-yellow">{t(note)}</div>;
}
