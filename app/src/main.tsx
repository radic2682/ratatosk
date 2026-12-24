// First: renames settings keys from before the rename (Strata), before anything reads them.
import "./core/legacy";
import React from "react";
import ReactDOM from "react-dom/client";
import "pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css";
import "./ui/tokens.css";
import "./ui/styles.css";
import App from "./App";
import { CrashGuard } from "./app/Crash";
import { removeBootShell, wireBootShell } from "./boot";
import { getLang } from "./i18n";
import { initZoom } from "./ui/zoom";
import { initGraphTheme } from "./ui/graphTheme";
import { initPlatform } from "./ui/platform";

wireBootShell();
document.documentElement.lang = getLang();

initZoom();
initGraphTheme();
initPlatform();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <CrashGuard>
      <App />
    </CrashGuard>
  </React.StrictMode>,
);
requestAnimationFrame(removeBootShell);
