// Patch files: the native save/open dialogs run in Rust (patch_save_file / patch_open_file), so
// the webview needs no file or dialog permission. In the browser (mock), a download and a file
// picker stand in. Content is base64: patches need not be UTF-8.
import { isTauri } from "../bridge";
import { base64ToBytes, bytesToBase64 } from "../core/patch";
import { MAX_PATCH } from "../protocol";

export interface OpenedPatch {
  name: string;
  /** base64; empty with `tooLarge`. */
  data: string;
  tooLarge?: boolean;
}

export interface PatchFiles {
  /** Resolves with where it was saved, or null when cancelled. */
  save(name: string, data: string): Promise<string | null>;
  /** Resolves with the picked file, or null when cancelled. */
  open(): Promise<OpenedPatch | null>;
}

const browser: PatchFiles = {
  async save(name, data) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([base64ToBytes(data) as BlobPart], { type: "text/x-patch" }));
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return a.download;
  },
  open() {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".patch,.diff,.mbox,.eml,.txt";
      input.onchange = () => {
        const f = input.files?.[0];
        if (!f) return resolve(null);
        if (f.size > MAX_PATCH) return resolve({ name: f.name, data: "", tooLarge: true });
        void f.arrayBuffer().then(
          (b) => resolve({ name: f.name, data: bytesToBase64(new Uint8Array(b)) }),
          () => resolve(null),
        );
      };
      input.click();
    });
  },
};

export const patchFiles: PatchFiles = isTauri
  ? {
      async save(name, data) {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<string | null>("patch_save_file", { name, data });
      },
      async open() {
        const { invoke } = await import("@tauri-apps/api/core");
        return invoke<OpenedPatch | null>("patch_open_file");
      },
    }
  : browser;
