// Settings keys from before the app was renamed from Strata: `strata.prefs` becomes
// `ratatosk.prefs`, and so on. The Rust side copies the old webview storage into the new app
// folder once (app/src-tauri/src/legacy.rs); this renames the keys inside it. A key that already
// exists under the new name wins. The old keys are removed from this storage only (they are
// copies; Strata's own folder is never touched), so a setting cleared later does not come back.

const OLD = "strata.";
const NEW = "ratatosk.";

export function renameLegacyKeys(storage: Storage): number {
  const old: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k?.startsWith(OLD)) old.push(k);
  }
  let moved = 0;
  for (const k of old) {
    const target = NEW + k.slice(OLD.length);
    const value = storage.getItem(k);
    if (value !== null && storage.getItem(target) === null) {
      storage.setItem(target, value);
      moved++;
    }
    storage.removeItem(k);
  }
  return moved;
}

/** Runs once at startup, before anything reads settings. Never throws. */
export function migrateLegacyStorage(): void {
  try {
    renameLegacyKeys(localStorage);
  } catch {
    // blocked storage: nothing to carry over
  }
}

// Imported first by main.tsx, so this runs before any module reads a setting.
migrateLegacyStorage();
