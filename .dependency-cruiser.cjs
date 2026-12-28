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
        "web/src/stores/** must not import web/src/(components|views|workbench)/** (grandfathered 3 stores are locked down individually below).",
      from: {
        path: "^web/src/stores/",
        pathNot: "^web/src/stores/(navigationStore|notificationsStore|uiModalStore)\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
      },
    },
    {
      name: "grandfathered-navigation-store-frozen",
      severity: "error",
      comment:
        "navigationStore.ts may only keep its existing pure TS nav helper imports (views/sorting.ts, views/workspaceState.ts); zero new UI imports allowed.",
      from: {
        path: "^web/src/stores/navigationStore\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
        pathNot: "^web/src/views/(sorting|workspaceState)\\.ts$",
      },
    },
    {
      name: "grandfathered-notifications-store-frozen",
      severity: "error",
      comment:
        "notificationsStore.ts may only keep its existing type-only import of components/TaskApprovalToast.tsx; zero new UI imports allowed.",
      from: {
        path: "^web/src/stores/notificationsStore\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
        pathNot: "^web/src/components/TaskApprovalToast\\.tsx$",
      },
    },
    {
      name: "grandfathered-ui-modal-store-frozen",
      severity: "error",
      comment:
        "uiModalStore.ts may only keep its existing type-only import of components/EnrollMachineModal.tsx; zero new UI imports allowed.",
      from: {
        path: "^web/src/stores/uiModalStore\\.ts$",
      },
      to: {
        path: "^web/src/(components|views|workbench)/",
        pathNot: "^web/src/components/EnrollMachineModal\\.tsx$",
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
        "web/ and desktop/ must import @hydra/protocol strictly through packages/protocol-ts/src/index.ts, never reaching into internal files (ed25519Compat.ts, vaultStorage.ts, generated/, etc.).",
      from: {
        path: "^(web|desktop)/",
      },
      to: {
        path: "^packages/protocol-ts/",
        pathNot: "^packages/protocol-ts/src/index\\.ts$",
      },
    },
    {
      name: "pdf-internals-encapsulated",
      severity: "error",
      comment:
        "Only web/src/components/pdf/PdfCanvasViewer.tsx may be referenced from outside web/src/components/pdf/; all other PDF viewer modules remain strictly internal.",
      from: {
        pathNot: "^web/src/components/pdf/",
      },
      to: {
        path: "^web/src/components/pdf/",
        pathNot: "^web/src/components/pdf/PdfCanvasViewer\\.tsx$",
      },
    },
    {
      name: "pdfjs-dist-encapsulated",
      severity: "error",
      comment:
        "pdfjs-dist must only be imported inside web/src/components/pdf/ so it stays isolated in the lazy-loaded PDF chunk.",
      from: {
        pathNot: "^web/src/components/pdf/",
      },
      to: {
        path: "(^|/)pdfjs-dist(/|$)",
      },
    },
    {
      name: "pdf-viewer-must-be-lazy",
      severity: "error",
      comment:
        "External callers must load PdfCanvasViewer.tsx dynamically (e.g. React.lazy(() => import(...))) or via type-only import; static runtime imports pull pdfjs-dist into the main bundle.",
      from: {
        pathNot: "^web/src/components/pdf/",
      },
      to: {
        path: "^web/src/components/pdf/PdfCanvasViewer\\.tsx$",
        dynamic: false,
        dependencyTypesNot: ["type-only"],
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
