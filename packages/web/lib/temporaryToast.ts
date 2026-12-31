// A failed temporary-session control on the web, told once. A write that only waits for a connection says nothing (it is sent again),
// and one the server refused for good was already told by the app's own failure toast (src/providers DispatchFailureToast).
import { toast } from "sonner";
import type { TranslateFn } from "@codecast/shared/i18n";
import { isParkedDispatchError } from "../store/mutativeMiddleware";
import { wasDispatchFailureReported } from "./dispatchBinding";
import { temporaryErrorText } from "./temporaryErrors";

export function toastTemporaryError(e: unknown, t?: TranslateFn): void {
  if (isParkedDispatchError(e) || wasDispatchFailureReported(e)) return;
  toast.error(temporaryErrorText(e, t));
}
