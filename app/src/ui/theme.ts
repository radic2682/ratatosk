import { useEffect, useState } from "react";
import { readJson, writeJson } from "../core/storage";

export type ThemePref = "system" | "light" | "dark";
const KEY = "strata.theme";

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
    return () => mq.removeEventListener("change", on);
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

