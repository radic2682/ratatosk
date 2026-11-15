// App-wide requests from menus, the palette and shortcuts to the App root, which owns the
// settings dialog, the tour and the tabs.
export type SettingsSection = "general" | "graph" | "commit" | "accounts" | "ai" | "about";

export type AppRequest = { kind: "settings"; section?: SettingsSection } | { kind: "tour" } | { kind: "demo" } | { kind: "launchpad" };

const listeners = new Set<(r: AppRequest) => void>();

export function requestApp(r: AppRequest) {
  for (const fn of listeners) fn(r);
}

export function onAppRequest(fn: (r: AppRequest) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export const openSettings = (section?: SettingsSection) => requestApp({ kind: "settings", section });
export const startTour = () => requestApp({ kind: "tour" });
export const openDemo = () => requestApp({ kind: "demo" });
export const openLaunchpad = () => requestApp({ kind: "launchpad" });
