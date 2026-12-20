import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import { App } from "./App.js";
import { I18nProvider } from "./i18n/index.js";
import { ThemeProvider } from "./theme/index.js";
import { registerHydraServiceWorker } from "./utils/pwa.js";

registerHydraServiceWorker();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <I18nProvider>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </I18nProvider>
  </React.StrictMode>
);
