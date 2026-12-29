import type { FunctionReturnType } from "convex/server";
import type { api } from "@codecast/convex/convex/_generated/api";
import type { useInboxStore } from "../store/inboxStore";
import { settingsDataKey } from "./settingsData";

export type AccountProfiles = FunctionReturnType<typeof api.accountSwitch.listAccountProfiles>;

/** The account rows every window already holds (useSyncSettings feeds them). */
export const accountProfilesOf = (st: ReturnType<typeof useInboxStore.getState>) =>
  st.settingsData[settingsDataKey("accountProfiles", st.currentUser?._id) ?? ""]?.value as AccountProfiles | undefined;
