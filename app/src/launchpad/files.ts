// Workspace files: the native save/open dialogs run in Rust (workspace_save_file /
// workspace_open_file), so the webview needs no file or dialog permission. In the browser
// (mock), a download and a file picker stand in.
import { isTauri } from "../bridge";

export interface WorkspaceFiles {
  /** Resolves with where it was saved, or null when cancelled. */
  save(name: string, content: string): Promise<string | null>;
  /** Resolves with the file's text, or null when cancelled. */
  open(): Promise<string | null>;
}

const browser: WorkspaceFiles = {
  async save(name, content) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([content], { type: "application/json" }));
    a.download = /\.json$/i.test(name) ? name : `${name}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return a.download;
  },
  open() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.onchange = () => {
        const f = input.files?.[0];
        if (!f) return resolve(null);
        if (f.size > 1024 * 1024) return resolve("");
        void f.text().then(resolve, () => resolve(null));
      };
      input.click();
    });
  },
};

export const workspaceFiles: WorkspaceFiles = isTauri
  ? {
      async save(name, content) {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<string | null>("workspace_save_file", { name, content });
      },
      async open() {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<string | null>("workspace_open_file");
      },
    }
  : browser;
