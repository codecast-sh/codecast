// A refused write on a change, said once: the app's own failure toast has often told the person already.
import { toast } from "sonner";
import { wasDispatchFailureReported } from "../dispatchBinding";
import { serverErrorText } from "../errorCause";

export const refused = (e: unknown): void => { if (!wasDispatchFailureReported(e)) toast.error(serverErrorText(e)); };
