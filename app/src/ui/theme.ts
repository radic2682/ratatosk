import { useEffect, useState } from "react";
import { readJson, writeJson } from "../core/storage";

export type ThemePref = "system" | "light" | "dark";
const KEY = "ratatosk.theme";

function systemDark() {
  return typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches;
}

function forced(): ThemePref | null {
  if (location.hash.includes("dark")) return "dark";
  if (location.hash.includes("light")) return "light";
  return null;
}

export function useTheme() {
  const [pref, setPref] = useState<ThemePref>(() => forced() ?? readJson<ThemePref>(KEY, "system"));
  const [sys, setSys] = useState(systemDark);

  useEffect(() => {
    if (typeof matchMedia === "undefined") return;
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSys(mq.matches);
    mq.addEventListener("change", on);
    // The desktop shell also reports OS theme switches; use them when available.
    let unlisten: (() => void) | null = null;
    let dead = false;
    if ("__TAURI_INTERNALS__" in window) {
      import("@tauri-apps/api/window")
        .then(({ getCurrentWindow }) => getCurrentWindow().onThemeChanged(({ payload }) => setSys(payload === "dark")))
        .then((fn) => (dead ? fn() : (unlisten = fn)))
        .catch(() => {});
    }
    return () => {
      dead = true;
      mq.removeEventListener("change", on);
      unlisten?.();
    };
  }, []);

  const effective = pref === "system" ? (sys ? "dark" : "light") : pref;
  useEffect(() => {
    document.documentElement.dataset.theme = effective;
    document.documentElement.style.colorScheme = effective;
  }, [effective]);

  const set = (next: ThemePref) => {
    setPref(next);
    writeJson(KEY, next);
  };
  return { pref, effective, set };
}

