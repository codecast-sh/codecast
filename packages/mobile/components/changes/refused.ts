// A refused write on a change, said once: the app's root line has often told the person already.
import { wasDispatchFailureReported } from '@codecast/web/lib/dispatchBinding';
import { serverErrorText } from '@codecast/web/lib/errorCause';
import { tActive } from '@codecast/shared/i18n';
import { appAlert } from '@/lib/popups';

export const refused = (e: unknown): void => {
  if (!wasDispatchFailureReported(e)) appAlert(tActive("That didn't save"), serverErrorText(e));
};
