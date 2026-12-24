// @vitest-environment node
// Every graph theme, light and dark, as ui/tokens.css resolves it: lanes readable against the
// graph's row backgrounds, initials readable on the lanes, lanes told apart from each other.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GRAPH_THEMES, type GraphThemeId } from "./graphThemes";

type RGB = [number, number, number];
type Mode = "light" | "dark";

const css = readFileSync(join(__dirname, "../ui/tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const blocks = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, sel, body]) => ({
  selectors: sel.split(",").map((s) => s.trim()),
  vars: Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, n, v]) => [n, v.trim()])),
}));

/** The variables on <html> for a theme and mode, in cascade order (low to high specificity). */
function varsOf(theme: GraphThemeId, mode: Mode): Record<string, string> {
  const order = [":root", `[data-graph-theme="${theme}"]`, ...(mode === "dark" ? [':root[data-theme="dark"]'] : [])];
  if (mode === "dark" && theme !== "default") order.push(`:root[data-theme="dark"][data-graph-theme="${theme}"]`);
  return Object.assign({}, ...order.flatMap((sel) => blocks.filter((b) => b.selectors.includes(sel)).map((b) => b.vars)));
}

const hex = (v: string): RGB => {
  const m = /^#([0-9a-f]{6})$/i.exec(v);
  if (!m) throw new Error(`not a #rrggbb colour: ${v}`);
  return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255) as RGB;
};
const linear = (c: RGB) => c.map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as RGB;
/** WCAG relative luminance and contrast ratio. */
const luminance = (c: RGB) => {
  const [r, g, b] = linear(c);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: RGB, b: RGB) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** `rgb(r g b / a%)` painted over an opaque colour (the selected row). */
const over = (rgba: string, base: RGB): RGB => {
  const m = /rgb\((\d+) (\d+) (\d+) \/ (\d+)%\)/.exec(rgba)!;
  return base.map((v, i) => v + (Number(m[i + 1]) / 255 - v) * (Number(m[4]) / 100)) as RGB;
};

/** Colour-vision deficiency simulation at full strength (Machado 2009), on linear RGB. */
const CVD: Record<string, number[][]> = {
  protan: [[0.152286, 1.052583, -0.204868], [0.114503, 0.786281, 0.099216], [-0.003882, -0.048116, 1.051998]],
  deutan: [[0.367322, 0.860646, -0.227968], [0.280085, 0.672501, 0.047413], [-0.01182, 0.04294, 0.968881]],
  tritan: [[1.255528, -0.076749, -0.178779], [-0.078411, 0.930809, 0.147602], [0.004733, 0.691367, 0.3039]],
};
function oklab(c: RGB, cvd?: number[][]): RGB {
  let v = linear(c);
  if (cvd) v = cvd.map((r) => Math.max(0, Math.min(1, r[0] * v[0] + r[1] * v[1] + r[2] * v[2]))) as RGB;
  const [r, g, b] = v;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
const closest = (lanes: RGB[], cvd?: number[][]) => {
  const labs = lanes.map((c) => oklab(c, cvd));
  return Math.min(...labs.flatMap((a, i) => labs.slice(i + 1).map((b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]))));
};

const lanesOf = (v: Record<string, string>) => Array.from({ length: 8 }, (_, i) => hex(v[`--lane-${i}`]));
const all = GRAPH_THEMES.flatMap((theme) => (["light", "dark"] as Mode[]).map((mode) => [theme, mode] as const));

describe("graph themes", () => {
  it.each(all)("%s %s: lanes are at least 3:1 on every row background", (theme, mode) => {
    const v = varsOf(theme, mode);
    const paper = hex(v["--paper"]);
    const backgrounds = [paper, hex(v["--row-alt"]), over(v["--graph-sel"], paper)];
    lanesOf(v).forEach((lane, i) => {
      for (const bg of backgrounds) expect(contrast(lane, bg), `lane ${i}`).toBeGreaterThanOrEqual(3);
    });
  });

  // The default theme's light colours carry white initials at 3:1 to 4.5:1 only; they are kept as
  // they are so the default look does not change.
  it.each(all)("%s %s: initials and the HEAD chip label are readable on every lane", (theme, mode) => {
    const v = varsOf(theme, mode);
    const min = theme === "default" && mode === "light" ? 3 : 4.5;
    for (const ink of ["--on-lane", "--node-ink", "--chip-head-fg"]) {
      lanesOf(v).forEach((lane, i) => expect(contrast(hex(v[ink]), lane), `${ink} on lane ${i}`).toBeGreaterThanOrEqual(min));
    }
  });

  // Greys have only lightness to differ by.
  it.each(all)("%s %s: no two lanes look alike", (theme, mode) => {
    expect(closest(lanesOf(varsOf(theme, mode)))).toBeGreaterThanOrEqual(theme === "mono" ? 0.04 : 0.05);
  });

  it.each(["light", "dark"] as Mode[])("the colour-blind theme stays apart in simulation (%s)", (mode) => {
    for (const [name, m] of Object.entries(CVD)) expect(closest(lanesOf(varsOf("cvd", mode)), m), name).toBeGreaterThanOrEqual(0.07);
  });
});
