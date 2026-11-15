// Window chrome per platform (docs/spec.md "Window chrome per platform"): macOS draws its traffic
// lights over the top-left corner (titleBar "overlay"), so we hide our window buttons and keep
// that corner free; Windows and Linux use our own title bar ("custom").
import { useSyncExternalStore } from "react";
import { bridge, type PlatformInfo } from "../bridge";

const fallback: PlatformInfo = { os: "windows", arch: "x86_64", titleBar: "custom", trafficLightInset: 0 };
let info: PlatformInfo = fallback;
const listeners = new Set<() => void>();

export const getPlatform = () => info;

/** Asks the backend once at startup and applies the inset to the page. */
export function initPlatform() {
  void bridge
    .platform()
    .then((p) => {
      info = p;
      const root = document.documentElement;
      root.dataset.os = p.os;
      root.style.setProperty("--tl-inset", p.titleBar === "overlay" ? `${p.trafficLightInset}px` : "0px");
      for (const fn of listeners) fn();
    })
    .catch(() => {});
}

export function usePlatform(): PlatformInfo {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => info,
  );
}
