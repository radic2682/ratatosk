// Folder paths as the server reports them: POSIX (`/home/dev/repo`) on a remote host, native
// Windows (`C:\Users\dev\repo`) for repositories on this computer. Paths *inside* a repository
// (what git prints for a file) always use `/` and never come through here.

/** Lists the drives (the level above every drive root); mirrors `DRIVES` in crates/server/src/fsops.rs. */
export const DRIVES = "\\";

/** `C:\…`, `C:/…`, a bare `C:`, a UNC path, or the drive list itself. */
export function isWindowsPath(p: string): boolean {
  return /^[A-Za-z]:([\\/]|$)/.test(p) || p.startsWith("\\\\") || p === DRIVES;
}

const trimEnd = (p: string) => p.replace(/[\\/]+$/, "");

/** `C:\` (a drive root), the drive list, or a POSIX root. */
export function isRootPath(p: string): boolean {
  if (isWindowsPath(p)) return p === DRIVES || /^[A-Za-z]:[\\/]*$/.test(p);
  return p === "/";
}

/** Nowhere further up: `/`, the drive list, or a UNC share. (A drive root still goes up, to the drive list.) */
export function isTopPath(p: string): boolean {
  return p === DRIVES || p === "/" || parentPath(p) === p;
}

/** Last segment: the folder name shown for a repository. */
export function baseName(p: string): string {
  if (isWindowsPath(p)) return trimEnd(p).split(/[\\/]/).pop() || p;
  return p.replace(/\/+$/, "").split("/").pop() || p;
}

/** `dir` + `name` the way the server would write it. */
export function joinPath(dir: string, name: string): string {
  if (dir === DRIVES) return `${name}\\`;
  if (isWindowsPath(dir)) return /[\\/]$/.test(dir) ? `${dir}${name}` : `${dir}\\${name}`;
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

/** One level up. A drive root goes to the drive list; the drive list and `/` stay. */
export function parentPath(p: string): string {
  if (isWindowsPath(p)) {
    if (p === DRIVES || /^[A-Za-z]:[\\/]*$/.test(p)) return DRIVES;
    const t = trimEnd(p);
    if (/^\\\\[^\\]+\\[^\\]+$/.test(t)) return t; // a UNC share is the top
    const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
    const up = t.slice(0, i);
    return /^[A-Za-z]:$/.test(up) ? `${up}\\` : up || DRIVES;
  }
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** Breadcrumb segments, each with the path that opens it. The root crumb is not included. */
export function pathCrumbs(p: string): { name: string; path: string }[] {
  if (p === DRIVES) return [];
  if (isWindowsPath(p)) {
    const unc = /^\\\\([^\\]+)\\([^\\]+)(.*)$/.exec(p);
    const parts = (unc ? unc[3] : p).split(/[\\/]/).filter(Boolean);
    const head = unc ? `\\\\${unc[1]}\\${unc[2]}` : parts.shift()!;
    let at = unc ? head : `${head}\\`;
    const out = [{ name: head, path: at }];
    for (const part of parts) {
      at = joinPath(at, part);
      out.push({ name: part, path: at });
    }
    return out;
  }
  const parts = p.split("/").filter(Boolean);
  return parts.map((name, i) => ({ name, path: "/" + parts.slice(0, i + 1).join("/") }));
}

/** `base` + a path relative to it (`/`-separated, as git writes it), in `base`'s own style. */
export function joinRelative(base: string, rel: string): string {
  if (isWindowsPath(base)) return joinPath(base, rel.replace(/\//g, "\\"));
  return joinPath(base.replace(/\/+$/, "") || "/", rel);
}

/** `path` relative to `root` if it lies inside it (either separator on Windows), else `path`. */
export function relativeTo(root: string, path: string): string {
  const sep = isWindowsPath(root) ? /[\\/]/ : /\//;
  const r = trimEnd(root);
  if (path.length > r.length && path.startsWith(r) && sep.test(path[r.length])) return path.slice(r.length + 1);
  return path;
}

/** The same folder on two paths (case and separators do not matter on Windows). */
export function samePath(a: string, b: string): boolean {
  if (isWindowsPath(a) && isWindowsPath(b)) return trimEnd(a).replace(/\//g, "\\").toLowerCase() === trimEnd(b).replace(/\//g, "\\").toLowerCase();
  return a === b;
}
