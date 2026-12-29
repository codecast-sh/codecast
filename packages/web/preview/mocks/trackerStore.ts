// Stand-in for store/inboxStore in the tracker-fields preview: the one collection the component reads and the locale.
import { create } from "zustand";

export const useInboxStore = create<any>(() => ({ trackerFields: {}, clientState: { ui: {} }, updateClientUI: () => {} }));
