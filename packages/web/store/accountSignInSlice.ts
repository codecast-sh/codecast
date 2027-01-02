// Which sign-in dialog is open: a saved account's (components/ProfileSignInDialog),
// or one to an account no machine holds yet (components/AddAccountDialog).
// Window level, not inside the hover panel that opens it: the sign-in happens
// in a browser, and the panel closes the moment the pointer leaves. Ephemeral
// (a modal toggle, never persisted). Spread into the store (inboxStore).
export type AccountSignInSlice = {
  profileSignIn: { deviceId: string; profile: string; start?: boolean } | null;
  openProfileSignIn: (target: { deviceId: string; profile: string; start?: boolean }) => void;
  closeProfileSignIn: () => void;
  addAccount: "claude" | "codex" | null;
  setAddAccount: (provider: "claude" | "codex" | null) => void;
};

export function createAccountSignInSlice(set: (patch: Partial<AccountSignInSlice>) => void): AccountSignInSlice {
  return {
    profileSignIn: null,
    openProfileSignIn: (target) => set({ profileSignIn: target }),
    closeProfileSignIn: () => set({ profileSignIn: null }),
    addAccount: null,
    setAddAccount: (provider) => set({ addAccount: provider }),
  };
}
