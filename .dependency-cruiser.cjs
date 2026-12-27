/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "Zero circular dependencies allowed across TypeScript modules.",
      from: {},
      to: {
        circular: true,
      },
    },
    {
      name: "cache-must-not-import-ui",
      severity: "error",
      comment:
        "web/src/cache/** must not depend on web/src/components/** or web/src/views/**. " +
        "TODO(R2.3): extract shared workroom state types out of coworkersState.ts and remove the single grandfathered exception below.",
      from: {
        path: "^web/src/cache/",
        pathNot: "^web/src/cache/memoryCache\\.ts$",
      },
      to: {
        path: "^web/src/(components|views)/",
      },
    },
    {
      name: "cache-memoryCache-no-new-ui-imports",
      severity: "error",
      comment:
        "TODO(R2.3): grandfather ONLY memoryCache.ts -> components/coworkers/coworkersState.ts; block any other UI import from memoryCache.ts.",
      from: {
        path: "^web/src/cache/memoryCache\\.ts$",
      },
      to: {
        path: "^web/src/(components|views)/",
        pathNot: "^web/src/components/coworkers/coworkersState\\.ts$",
      },
    },
    {
      name: "protocol-must-not-import-apps",
      severity: "error",
      comment: "packages/protocol-ts/** must remain independent of web/** and desktop/**.",
      from: {
        path: "^packages/protocol-ts/",
      },
      to: {
        path: "^(web|desktop)/",
      },
    },
  ],
  options: {
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "web/tsconfig.json",
    },
    exclude: {
      path: "(^|/)(dist|node_modules|target)/|\\.test\\.tsx?$",
    },
    enhancedResolveOptions: {
      exportsFields: ["exports"],
      conditionNames: ["import", "require", "node", "default", "types"],
      mainFields: ["module", "main", "types", "typings"],
    },
    reporterOptions: {
      text: {
        highlightFocused: true,
      },
    },
  },
};
