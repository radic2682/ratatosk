// "This computer" in the mock bridge: a Windows-style folder tree (made-up data), so the picker
// and the path helpers are exercised with `C:\Users\dev\…` paths the way a real local session is.
import type { DirEntry } from "../../protocol";
import { DRIVES, joinPath, parentPath } from "../../core/paths";
import type { RepoKind } from "./repo";

export const LOCAL_HOME = "C:\\Users\\dev";

const d = (name: string): DirEntry => ({ name, isDir: true, isRepo: false });
const r = (name: string): DirEntry => ({ name, isDir: true, isRepo: true });
const f = (name: string): DirEntry => ({ name, isDir: false, isRepo: false });

/** Case-insensitive, no trailing separator: how Windows compares folders. */
const key = (p: string) => p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();

export function createLocalFs() {
  const tree = new Map<string, DirEntry[]>();
  const kinds = new Map<string, RepoKind>();
  const put = (path: string, entries: DirEntry[]) => tree.set(key(path), entries);

  put(DRIVES, [d("C:"), d("D:")]);
  put("C:\\", [d("Program Files"), d("Users"), d("Windows"), f("pagefile.sys")]);
  put("D:\\", [d("Archive"), d("Games")]);
  put("D:\\Archive", [r("old-notes")]);
  put("D:\\Games", []);
  put("C:\\Program Files", []);
  put("C:\\Windows", []);
  put("C:\\Users", [d("dev"), d("Public")]);
  put("C:\\Users\\Public", []);
  put(LOCAL_HOME, [d("projects"), d("Documents"), d("Downloads"), d(".ssh"), f("notes.txt")]);
  put(`${LOCAL_HOME}\\projects`, [r("ratatosk"), r("sensor-hub"), r("empty-repo"), d("playground")]);
  put(`${LOCAL_HOME}\\projects\\playground`, [d("scratch"), f("main.c")]);
  put(`${LOCAL_HOME}\\projects\\playground\\scratch`, []);
  put(`${LOCAL_HOME}\\Documents`, [f("todo.docx")]);
  put(`${LOCAL_HOME}\\Downloads`, []);
  put(`${LOCAL_HOME}\\.ssh`, [f("config")]);
  kinds.set(key(`${LOCAL_HOME}\\projects\\ratatosk`), "big");
  kinds.set(key(`${LOCAL_HOME}\\projects\\sensor-hub`), "medium");
  kinds.set(key(`${LOCAL_HOME}\\projects\\empty-repo`), "empty");
  kinds.set(key("D:\\Archive\\old-notes"), "medium");

  /** `C:` and `C:/x` the way Windows takes them; `~` is the home folder. */
  const norm = (path: string): string => {
    let p = path.trim() || "~";
    if (p === "~") p = LOCAL_HOME;
    else if (/^~[\\/]/.test(p)) p = LOCAL_HOME + p.slice(1);
    p = p.replace(/\//g, "\\");
    if (/^[A-Za-z]:$/.test(p)) p += "\\";
    return p;
  };

  return {
    home: LOCAL_HOME,
    norm,
    /** `null`: no such folder. */
    list(path: string): { path: string; entries: DirEntry[] } | null {
      const p = norm(path);
      const entries = tree.get(key(p)) ?? (kinds.has(key(p)) ? [d(".git"), f("README.md"), d("src")] : null);
      if (!entries) return null;
      // like canonicalize: upper-case drive letter, no trailing separator except a root
      const shown = p === DRIVES ? p : /^[A-Za-z]:\\?$/.test(p) ? p.slice(0, 1).toUpperCase() + ":\\" : p.replace(/\\+$/, "");
      return { path: shown, entries };
    },
    // A read-only view's copy (bridge/mock/forge.ts openView) exists wherever it is asked for.
    kind: (path: string): RepoKind | undefined => kinds.get(key(norm(path))) ?? (/\\view-cache\\[^\\]+\\[^\\]+\.git$/i.test(norm(path)) ? "medium" : undefined),
    /** Repositories under `root`, at most `depth` levels down. */
    scan(root: string, depth: number): string[] {
      const base = key(norm(root));
      const out: string[] = [];
      for (const [k] of kinds) {
        if (k !== base && !k.startsWith(base.endsWith("\\") ? base : base + "\\")) continue;
        const rest = k.slice(base.length).split("\\").filter(Boolean);
        if (rest.length > depth) continue;
        out.push(realPath(k));
      }
      return out.sort();
    },
    add(path: string, kind: RepoKind): string | null {
      const p = norm(path).replace(/\\+$/, "");
      if (kinds.has(key(p)) || tree.has(key(p))) return null;
      const parent = parentPath(p);
      const name = p.slice(p.lastIndexOf("\\") + 1);
      const siblings = tree.get(key(parent)) ?? [];
      tree.set(key(parent), [...siblings, r(name)]);
      kinds.set(key(p), kind);
      return p;
    },
  };

  /** The stored (lower-case) key back to a display path: only names we seeded matter here. */
  function realPath(k: string): string {
    const parts = k.split("\\");
    let at = parts[0].toUpperCase() + "\\";
    for (const part of parts.slice(1)) {
      const hit = (tree.get(key(at)) ?? []).find((e) => e.name.toLowerCase() === part);
      at = joinPath(at, hit?.name ?? part);
    }
    return at;
  }
}

export type LocalFs = ReturnType<typeof createLocalFs>;
