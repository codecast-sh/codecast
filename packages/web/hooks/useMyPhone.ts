// Settings › Phone's feeder and reader, for both apps: channels.linqInbound.myPhone
// into the `myPhone` singleton, and the singleton back out. undefined until
// the cache or the server has it. Write through the store's phoneSettingsSlice
// actions (startPhonePairing, unpairPhone, setPhoneTextKinds).
import { api } from "@codecast/convex/convex/_generated/api";
import { useInboxStore } from "../store/inboxStore";
import type { MyPhone } from "../store/phoneSettingsSlice";
import { useSyncCollection } from "./useSyncCollection";

export function useMyPhone(): MyPhone | undefined {
  useSyncCollection("myPhone", api.channels.linqInbound.myPhone, {});
  return useInboxStore((s) => s.myPhone ?? undefined);
}
