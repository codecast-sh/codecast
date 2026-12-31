// The answers of each interface language, by domain: one file per area of the
// interface, so two changes to different screens never meet in one file. A
// new domain joins ZH_CN_DOMAINS here; packages/shared/i18n/i18n.test.ts
// refuses a sentence answered twice.

import { commonZhCN } from "./zh-CN/common";
import { settingsZhCN } from "./zh-CN/settings";
import { navigationZhCN } from "./zh-CN/navigation";
import { conversationZhCN } from "./zh-CN/conversation";
import { inboxAndPaletteZhCN } from "./zh-CN/inboxAndPalette";
import { temporaryZhCN } from "./zh-CN/temporary";
import { changesZhCN } from "./zh-CN/changes";
import { noMemoryZhCN } from "./zh-CN/noMemory";

export const ZH_CN_DOMAINS = {
  common: commonZhCN,
  settings: settingsZhCN,
  navigation: navigationZhCN,
  conversation: conversationZhCN,
  inboxAndPalette: inboxAndPaletteZhCN,
  temporary: temporaryZhCN,
  changes: changesZhCN,
  noMemory: noMemoryZhCN,
} as const satisfies Record<string, Readonly<Record<string, string>>>;

/** Every zh-CN answer in one table: an English source string to its text. */
export const zhCNCatalog: Readonly<Record<string, string>> = Object.assign({}, ...Object.values(ZH_CN_DOMAINS));
