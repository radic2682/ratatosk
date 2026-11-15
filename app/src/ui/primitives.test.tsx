// Esc closes the top dialog only; IME composition never closes it.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog, Modal } from "./primitives";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const esc = (isComposing = false) =>
  act(() => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing, bubbles: true }));
  });

describe("dialogs", () => {
  it("Esc closes a dialog, but not mid-composition", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const onClose = vi.fn();
    act(() => root.render(<ConfirmDialog title="t" message="m" confirmLabel="ok" onConfirm={() => {}} onClose={onClose} />));
    esc(true);
    expect(onClose).not.toHaveBeenCalled();
    esc();
    expect(onClose).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it("Esc closes only the topmost of stacked dialogs", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const outer = vi.fn();
    const inner = vi.fn();
    act(() =>
      root.render(
        <>
          <Modal title="outer" onClose={outer}>
            a
          </Modal>
          <Modal title="inner" onClose={inner}>
            b
          </Modal>
        </>,
      ),
    );
    esc();
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});
