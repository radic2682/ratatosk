// Turns a lowlight/hast tree into flat text segments with class names, so the
// diff can render highlighted code as plain React text (no HTML strings).

interface HastText {
  type: "text";
  value: string;
}
interface HastElement {
  type: "element";
  properties?: { className?: string[] | string };
  children: HastNode[];
}
interface HastRoot {
  type: "root";
  children: HastNode[];
}
type HastNode = HastText | HastElement | HastRoot | { type: string; children?: HastNode[] };

export function flattenHast(root: HastNode): { text: string; cls: string }[] {
  const out: { text: string; cls: string }[] = [];
  const walk = (n: HastNode, cls: string) => {
    if (n.type === "text") {
      const v = (n as HastText).value;
      if (!v) return;
      const last = out[out.length - 1];
      if (last && last.cls === cls) last.text += v;
      else out.push({ text: v, cls });
      return;
    }
    let next = cls;
    if (n.type === "element") {
      const c = (n as HastElement).properties?.className;
      const own = Array.isArray(c) ? c.join(" ") : c ?? "";
      next = own || cls;
    }
    for (const ch of (n as { children?: HastNode[] }).children ?? []) walk(ch, next);
  };
  walk(root, "");
  return out;
}

const EXT: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  rs: "rust",
  go: "go",
  py: "python",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  swift: "swift",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  htm: "xml",
  xml: "xml",
  svg: "xml",
  vue: "xml",
  md: "markdown",
  markdown: "markdown",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  cfg: "ini",
  sql: "sql",
  lua: "lua",
  dockerfile: "dockerfile",
  makefile: "makefile",
  mk: "makefile",
  diff: "diff",
  patch: "diff",
};

/** highlight.js language name for a path, or null when we don't highlight it. */
export function languageFor(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
  if (name === "makefile" || name === "gnumakefile") return "makefile";
  const dot = name.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT[name.slice(dot + 1)] ?? null;
}

export const IMAGE_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

export function imageMime(path: string): string | null {
  const dot = path.lastIndexOf(".");
  return dot < 0 ? null : IMAGE_EXT[path.slice(dot + 1).toLowerCase()] ?? null;
}
