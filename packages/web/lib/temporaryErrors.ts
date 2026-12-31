// A failed temporary-session control as the person reads it: the server's sentence, in their language when it is one of the known refusals.
import { tActive, type TranslateFn } from "@codecast/shared/i18n";
import { temporaryRefusalText } from "@codecast/shared/contracts/temporarySessions";
import { serverErrorText } from "./errorCause";

export function temporaryErrorText(error: unknown, t: TranslateFn = tActive): string {
  return temporaryRefusalText(t, serverErrorText(error));
}
