import { toast } from "sonner";
import { copyToClipboard } from "./utils";

/** Copy text and say so: a toast on success, another when the clipboard refuses.
 *  Resolves to whether it was copied, for a control that shows its own check. */
export async function copyText(text: string, ok = "Copied"): Promise<boolean> {
  try {
    await copyToClipboard(text);
    toast.success(ok);
    return true;
  } catch {
    // The text itself, so it can still be selected and copied by hand.
    toast.error("Couldn't copy", { description: text });
    return false;
  }
}
