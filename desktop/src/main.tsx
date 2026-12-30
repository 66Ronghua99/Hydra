import React from "react";
import ReactDOM from "react-dom/client";
import { DesktopEntry } from "./components/DesktopEntry";
import "./styles.css";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <DesktopEntry />
  </React.StrictMode>
);
