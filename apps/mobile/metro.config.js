const path = require("path");
const { getDefaultConfig } = require("expo/metro-config");

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, "../..");
const protocolSrcRoot = path.resolve(workspaceRoot, "packages/protocol-ts/src") + path.sep;

const config = getDefaultConfig(projectRoot);

// Support pnpm workspace resolution for @hydra/protocol/p2p inside apps/mobile.
config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, "node_modules"),
  path.resolve(workspaceRoot, "node_modules"),
];
config.resolver.unstable_enableSymlinks = true;
config.resolver.unstable_enablePackageExports = true;

// packages/protocol-ts uses TypeScript NodeNext ESM `.js` extensions in relative imports
// (e.g. `export * from "./types.js"` pointing to `types.ts`). Map `.js` -> extensionless
// inside packages/protocol-ts/src/ so Metro resolves the corresponding `.ts` source file.
const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  const resolve = (name) =>
    defaultResolveRequest
      ? defaultResolveRequest(context, name, platform)
      : context.resolveRequest(context, name, platform);

  if (
    moduleName.startsWith(".") &&
    moduleName.endsWith(".js") &&
    context.originModulePath &&
    context.originModulePath.startsWith(protocolSrcRoot)
  ) {
    try {
      return resolve(moduleName);
    } catch {
      return resolve(moduleName.slice(0, -3));
    }
  }
  return resolve(moduleName);
};

module.exports = config;
