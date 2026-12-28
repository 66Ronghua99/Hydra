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
      name: "utils-cache-i18n-must-not-import-ui",
      severity: "error",
      comment:
        "web/src/(cache|utils|i18n)/** must stay UI-free and never import web/src/(components|views|workbench)/**.",
      from: {
        path: "^web/src/(cache|utils|i18n)/",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
      },
    },
    {
      name: "stores-must-not-import-ui",
      severity: "error",
      comment:
        "web/src/stores/** must not import web/src/(components|views|workbench)/** (grandfathered 3 stores are locked down by grandfathered-stores-no-new-ui-imports).",
      from: {
        path: "^web/src/stores/",
        // Grandfathered existing coupling (strictly frozen by the rule below):
        // - navigationStore.ts -> views/sorting.ts, views/workspaceState.ts (pure TS nav helpers)
        // - notificationsStore.ts -> components/TaskApprovalToast.tsx (type-only TaskApprovalToastItem)
        // - uiModalStore.ts -> components/EnrollMachineModal.tsx (type-only EnrollModalState)
        pathNot: "^web/src/stores/(navigationStore|notificationsStore|uiModalStore)\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
      },
    },
    {
      name: "grandfathered-stores-no-new-ui-imports",
      severity: "error",
      comment:
        "Grandfathered stores (navigationStore, notificationsStore, uiModalStore) may not add any new imports from web/src/(components|views|workbench)/** beyond their 4 frozen existing targets.",
      from: {
        path: "^web/src/stores/(navigationStore|notificationsStore|uiModalStore)\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
        pathNot:
          "^web/src/(views/(sorting|workspaceState)\\.ts|components/(TaskApprovalToast|EnrollMachineModal)\\.tsx)$",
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
    {
      name: "protocol-compat-encapsulated",
      severity: "error",
      comment:
        "Legacy Ed25519 compat and vault IndexedDB storage internals must remain encapsulated inside packages/protocol-ts; web/ and desktop/ must import via @hydra/protocol.",
      from: {
        path: "^(web|desktop)/",
      },
      to: {
        path: "^packages/protocol-ts/src/(ed25519Compat|vaultStorage)\\.ts$",
      },
    },
    {
      name: "pdf-internals-encapsulated",
      severity: "error",
      comment:
        "PDF viewer internals and pdfjs-dist must only be imported inside web/src/components/pdf/ so external callers cannot bypass React.lazy and pull pdfjs-dist into the main bundle.",
      from: {
        pathNot: "^web/src/components/pdf/",
      },
      to: {
        path: "^web/src/components/pdf/(pdfDocumentLoader|pdfViewerState|PdfPageCanvas|PdfToolbar)\\.(ts|tsx)$|(^|/)pdfjs-dist(/|$)",
      },
    },
    {
      name: "no-dev-deps-in-prod",
      severity: "error",
      comment: "Production TypeScript modules must not import devDependencies.",
      from: {
        path: "^(web|packages/protocol-ts)/src/",
      },
      to: {
        dependencyTypes: ["npm-dev"],
      },
    },
  ],
  options: {
    combinedDependencies: true,
    doNotFollow: {
      path: "node_modules",
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: "web/tsconfig.json",
    },
    exclude: {
      path: "^((web|desktop|e2e|packages/[^/]+|internal/hub/webui)/(dist|target)/|desktop/src-tauri/target/)|\\.test\\.tsx?$",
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
