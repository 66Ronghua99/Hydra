import { EN_COMMON } from "./common.js";
import { EN_AUTH } from "./auth.js";
import { EN_WORKSPACE } from "./workspace.js";
import { EN_CHAT } from "./chat.js";
import { EN_COWORKERS } from "./coworkers.js";
import { EN_TASKS } from "./tasks.js";
import { EN_SETTINGS } from "./settings.js";
import { EN_ONBOARDING } from "./onboarding.js";
import { EN_DESKTOP_DEVICES } from "./desktopDevices.js";

export const EN_MESSAGES = {
  ...EN_COMMON,
  ...EN_AUTH,
  ...EN_WORKSPACE,
  ...EN_CHAT,
  ...EN_COWORKERS,
  ...EN_TASKS,
  ...EN_SETTINGS,
  ...EN_ONBOARDING,
  ...EN_DESKTOP_DEVICES,
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;
