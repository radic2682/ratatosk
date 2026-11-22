/** True when a matching element is open in the shown tab (a background tab's panes stay mounted but hidden). */
export const hasOpenOverlay = (selector: string) => [...document.querySelectorAll(selector)].some((el) => !el.closest("[hidden]"));
