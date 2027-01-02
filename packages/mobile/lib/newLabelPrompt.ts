import { useInboxStore } from '@codecast/web/store/inboxStore';
import { callerTells } from '@/lib/dispatchFailureNotice';
import { mobileCreateErrorMessage, mobileCreateFailureDisposition } from '@/lib/durableCreatePolicy';
import { appAlert, appPrompt } from '@/lib/popups';
import { showNotice } from '@/lib/undoBar';

/** Asks for a new label's name, creates it, and files `conversationId` under it when given. */
export function promptNewLabel(conversationId?: string): void {
  appPrompt('New label', {
    placeholder: 'Name',
    confirm: 'Create',
    onSubmit: (name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      const attemptCreate = async () => {
        try {
          await useInboxStore.getState().createBucket(
            { name: trimmed },
            conversationId ? { version: 1, kind: "assignBucket", conversationIds: [conversationId] } : undefined,
          );
        } catch (error) {
          if (mobileCreateFailureDisposition(error) === "accepted-pending") {
            showNotice('Label queued until CodeCast reconnects');
            return;
          }
          // The dialog holds the Retry, so it speaks and the root line does not.
          callerTells(error);
          appAlert(
            "Couldn't create label",
            mobileCreateErrorMessage("label", error),
            [
              { text: 'Cancel', style: 'cancel' },
              { text: 'Retry', onPress: () => void attemptCreate() },
            ],
          );
        }
      };
      void attemptCreate();
    },
  });
}
