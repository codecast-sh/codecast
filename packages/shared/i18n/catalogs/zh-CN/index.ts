import { commonZhCN } from "./common";
import { conversationZhCN } from "./conversation";
import { navigationZhCN } from "./navigation";
import { settingsZhCN } from "./settings";

export const zhCNCatalog: Record<string, string> = {
  ...commonZhCN,
  ...settingsZhCN,
  ...navigationZhCN,
  ...conversationZhCN,
};
