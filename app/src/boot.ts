// Wires the static startup title bar in index.html (before React mounts) so the
// window can always be moved and closed. React removes it once the app is up.
import { bridge } from "./bridge";

export function wireBootShell() {
  const boot = document.getElementById("boot");
  if (!boot) return;
  boot.querySelectorAll<HTMLButtonElement>("button[data-action]").forEach((b) => {
    b.addEventListener("click", () => {
      const a = b.dataset.action as "minimize" | "toggleMaximize" | "close";
      void bridge.windowControl(a).catch(() => {});
    });
  });
}

export function removeBootShell() {
  document.getElementById("boot")?.remove();
}
