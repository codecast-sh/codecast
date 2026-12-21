// Handoff to Device: a session handed to this phone from another screen (the
// web's "Handoff to Device", `cast phone`) opens here the next time the app
// comes to the front, signed in. The server keeps one waiting per account and
// clears it when it is claimed, so it opens once (convex phoneHandoff.ts).

import { useEffect } from 'react';
import { AppState } from 'react-native';
import { router } from 'expo-router';
import { api } from '@codecast/convex/convex/_generated/api';
import { convex } from '@/lib/convex';
import { catchUpConversation, currentRoute } from '@/lib/foregroundResume';

let claiming = false;

async function claimHandoff() {
  if (claiming) return;
  claiming = true;
  try {
    const handoff = await convex.mutation(api.phoneHandoff.claim, {});
    if (!handoff) return;
    const id = String(handoff.conversation_id);
    void catchUpConversation(id);
    const path = `/session/${id}`;
    if (currentRoute() !== path) router.push(path as never);
  } catch {
    // The next return to the front asks again.
  } finally {
    claiming = false;
  }
}

export function usePhoneHandoff(signedIn: boolean) {
  useEffect(() => {
    if (!signedIn) return;
    void claimHandoff();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void claimHandoff();
    });
    return () => sub.remove();
  }, [signedIn]);
}
