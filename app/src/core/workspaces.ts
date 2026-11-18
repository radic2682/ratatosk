// Workspaces: named sets of repositories (ssh target + repo path) to open together and to share
// with a team as a JSON file. Only targets, paths and names are kept: never passwords, keys,
// tokens or server output. Imported files are untrusted: every field is checked and anything
// else is dropped.
import { readJson, writeJson } from "./storage";
import { LOCAL_TARGET } from "../protocol";
import { isSshTarget } from "./text";

export interface WorkspaceRepo {
  /** ssh target as written in ~/.ssh/config or user@host[:port]. */
  target: string;
  path: string;
}

export interface Workspace {
  id: string;
  name: string;
  repos: WorkspaceRepo[];
}

export const WORKSPACES_KEY = "ratatosk.workspaces";
export const MAX_WORKSPACES = 30;
export const MAX_REPOS = 40;
/** File format marker and version. */
export const FILE_VERSION = 1;

const clean = (s: unknown, max: number): string | null => {
  if (typeof s !== "string") return null;
  const v = s.trim();
  if (!v || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) return null;
  return v;
};

/** A target as Ratatosk accepts it for connecting: this computer, or an ssh alias or user@host[:port], no options. */
export function validTarget(s: string): boolean {
  return s === LOCAL_TARGET || (isSshTarget(s) && !s.startsWith("-"));
}

/** A repo path on the server: absolute (`/…`, or `C:\…` on this computer) or ~-relative, no `..` segments. */
export function validPath(s: string): boolean {
  if (!(s.startsWith("/") || s === "~" || s.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(s))) return false;
  return !s.split(/[\\/]/).some((seg) => seg === "..");
}

function cleanRepos(raw: unknown): WorkspaceRepo[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceRepo[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const target = clean((r as WorkspaceRepo).target, 200);
    const path = clean((r as WorkspaceRepo).path, 1024);
    if (!target || !path || !validTarget(target) || !validPath(path)) continue;
    if (out.some((x) => x.target === target && x.path === path)) continue;
    out.push({ target, path });
    if (out.length === MAX_REPOS) break;
  }
  return out;
}

let seq = 0;
export const newWorkspaceId = () => `ws-${Date.now().toString(36)}-${++seq}`;

/** Saved workspaces, malformed entries dropped. */
export function loadWorkspaces(): Workspace[] {
  const raw = readJson<unknown>(WORKSPACES_KEY, []);
  if (!Array.isArray(raw)) return [];
  const out: Workspace[] = [];
  for (const w of raw) {
    if (!w || typeof w !== "object") continue;
    const name = clean((w as Workspace).name, 80);
    const id = clean((w as Workspace).id, 80) ?? newWorkspaceId();
    const repos = cleanRepos((w as Workspace).repos);
    if (!name || !repos.length) continue;
    out.push({ id, name, repos });
    if (out.length === MAX_WORKSPACES) break;
  }
  return out;
}

export function saveWorkspaces(list: Workspace[]) {
  writeJson(WORKSPACES_KEY, list.slice(0, MAX_WORKSPACES));
}

/** The shareable file: a marker, the name and the repos. Nothing else. */
export function exportWorkspace(w: Workspace): string {
  return JSON.stringify({ ratatoskWorkspace: FILE_VERSION, name: w.name, repos: w.repos.map((r) => ({ target: r.target, path: r.path })) }, null, 2) + "\n";
}

export type ImportError = "notJson" | "notWorkspace" | "newer" | "empty";

/** Reads a shared file. Unknown fields are ignored; bad repos are dropped. */
export function importWorkspace(text: string): { ok: true; workspace: Workspace; dropped: number } | { ok: false; error: ImportError } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, error: "notJson" };
  }
  if (!v || typeof v !== "object") return { ok: false, error: "notWorkspace" };
  // Files saved before the app was renamed from Strata carry `strataWorkspace`.
  const o = v as { ratatoskWorkspace?: unknown; strataWorkspace?: unknown; name?: unknown; repos?: unknown };
  const version = "ratatoskWorkspace" in o ? o.ratatoskWorkspace : o.strataWorkspace;
  if (typeof version !== "number") return { ok: false, error: "notWorkspace" };
  if (version > FILE_VERSION) return { ok: false, error: "newer" };
  const repos = cleanRepos(o.repos);
  const total = Array.isArray(o.repos) ? o.repos.length : 0;
  if (!repos.length) return { ok: false, error: "empty" };
  const name = clean(o.name, 80) ?? "Workspace";
  return { ok: true, workspace: { id: newWorkspaceId(), name, repos }, dropped: Math.max(0, total - repos.length) };
}

/** A name not yet taken ("팀 A", "팀 A 2"…). */
export function uniqueName(name: string, taken: string[]): string {
  if (!taken.includes(name)) return name;
  for (let i = 2; ; i++) if (!taken.includes(`${name} ${i}`)) return `${name} ${i}`;
}
