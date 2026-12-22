import { useCallback, useState } from "react";

/**
 * Soft top/bottom fade for a scroll box, shown only on the sides that have more content.
 * Returns a ref for the box and the class names to put on it ("fade-t", "fade-b").
 */
export function useScrollFade<T extends HTMLElement>() {
  const [cls, setCls] = useState("");
  // A ref callback: the box may come and go while its component stays mounted.
  const ref = useCallback((el: T | null) => {
    if (!el) return;
    const update = () => {
      const top = el.scrollTop > 1;
      const bottom = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
      const next = [top && "fade-t", bottom && "fade-b"].filter(Boolean).join(" ");
      setCls((c) => (c === next ? c : next));
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(el);
    // Content changes (rows added/removed) also change overflow.
    const mo = new MutationObserver(update);
    mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener("scroll", update);
      ro?.disconnect();
      mo.disconnect();
    };
  }, []);
  return { ref, cls };
}
