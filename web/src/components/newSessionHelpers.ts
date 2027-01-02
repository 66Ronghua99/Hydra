import { BUILTIN_CLI_ORDER } from "../cli/registry.js";
import { isAbsolutePath } from "../utils/pathUtils.js";
import {
  PERMISSION_MODE_ORDER,
  permissionModeDescriptionKey,
  permissionModeLabelKey,
} from "../utils/permissionModes.js";

export const NEW_SESSION_SUPPORTED_CLIS = BUILTIN_CLI_ORDER;
export const NEW_SESSION_PERMISSION_MODES = PERMISSION_MODE_ORDER;
export {
  isAbsolutePath as isValidNewSessionProjectPath,
  permissionModeDescriptionKey,
  permissionModeLabelKey,
};
