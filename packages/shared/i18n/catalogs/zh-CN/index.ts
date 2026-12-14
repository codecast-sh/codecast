import { commonZhCN } from "./common";
import { navigationZhCN } from "./navigation";
import { settingsZhCN } from "./settings";

export const zhCNCatalog: Record<string, string> = {
  ...commonZhCN,
  ...settingsZhCN,
  ...navigationZhCN,
};
