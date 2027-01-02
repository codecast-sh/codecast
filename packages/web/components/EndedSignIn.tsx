"use client";

import { api } from "@codecast/convex/convex/_generated/api";
import { useCodecastSignOut } from "../hooks/useCodecastSignOut";
import { useMountEffect } from "../hooks/useMountEffect";
import { useQueryNoThrow } from "../hooks/useQueryNoThrow";
import { leaveEndedSignIn } from "../lib/endedSignIn";

function Leave() {
  const signOut = useCodecastSignOut();
  useMountEffect(() => {
    const href = leaveEndedSignIn();
    void signOut().then(() => window.location.assign(href));
  });
  return null;
}

/** Signs a window out when its account no longer exists: removed when its
 *  person connected another one, here or on another device, or deleted. The
 *  phone's is in packages/mobile/lib/auth.tsx. */
export function EndedSignIn() {
  const { data: ended } = useQueryNoThrow(api.accountEmail.signInEnded, {});
  return ended === true ? <Leave /> : null;
}
