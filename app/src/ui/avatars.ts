// Optional profile photos (settings menu: 프로필 사진). Off by default: Ratatosk makes no network
// requests besides update checks unless the user turns this on. Sources:
// - Gravatar: md5 of the address, d=404 so a missing photo is a clean miss.
// - 연결한 계정 (forge): the Rust backend asks the connected GitHub / GitLab / Gitea account whose
//   server serves the repository's remote (forge_avatar; the token never reaches the web view)
//   and answers with a data: URL. An address is only ever sent for a repository it appears in.
// - 연결한 계정, 없으면 Gravatar: the account first, Gravatar when it has no photo.
// Loaded images are kept in memory for the session; misses are remembered so nothing is fetched
// twice (the backend also keeps a small on-disk cache for the forge source).
import { useSyncExternalStore } from "react";
import { isTauri } from "../bridge";
import { mockAvatarUrl } from "../bridge/mock/avatars";
import { gravatarHash } from "../core/md5";
import { readJson, writeJson } from "../core/storage";
import { forge } from "../forge/api";

export type AvatarPref = "off" | "gravatar" | "forge" | "forgeGravatar";
export const AVATAR_KEY = "ratatosk.avatars";
const PREFS: AvatarPref[] = ["off", "gravatar", "forge", "forgeGravatar"];

export const getAvatarPref = (): AvatarPref => {
  const v = readJson<AvatarPref>(AVATAR_KEY, "off");
  return PREFS.includes(v) ? v : "off";
};

/** Photo size to ask for: 2x the 21px node (and 32px header) is crisp; 3x screens get 96. */
export const avatarSize = (dpr: number) => (dpr > 2 ? 96 : 64);

export const gravatarUrl = (email: string, size: number) => `https://www.gravatar.com/avatar/${gravatarHash(email)}?s=${size}&d=404`;

export type AvatarEntry = { state: "loading" } | { state: "ok"; bitmap: ImageBitmap; url: string } | { state: "miss" };

type Loader = (url: string) => Promise<ImageBitmap>;

const normalize = (email: string) => email.trim().toLowerCase();

export class AvatarStore {
  private entries = new Map<string, AvatarEntry>();
  /** Waiting loads, newest first; `screen` ones are dropped when they scroll away. */
  private queue: { key: string; screen: boolean }[] = [];
  private active = 0;
  private listeners = new Set<() => void>();
  private pending = false;
  version = 0;

  /**
   * `urlFor` runs when a load starts (so an async source, the forge lookup, is limited to `max`
   * at a time and skipped for rows that scrolled away first); null means no photo.
   */
  constructor(
    private loader: Loader,
    private urlFor: (email: string) => string | null | Promise<string | null>,
    private isOn: () => boolean,
    private max = 6,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };

  getVersion = () => this.version;

  /** Batches change notifications so a burst of loads causes one redraw. */
  changed() {
    if (this.pending) return;
    this.pending = true;
    queueMicrotask(() => {
      this.pending = false;
      this.version++;
      for (const fn of this.listeners) fn();
    });
  }

  get(email: string | null | undefined): AvatarEntry | undefined {
    if (!email || !this.isOn()) return undefined;
    return this.entries.get(normalize(email));
  }

  /** Bitmap for a loaded photo, or null. */
  bitmap(email: string | null | undefined): ImageBitmap | null {
    const e = this.get(email);
    return e?.state === "ok" ? e.bitmap : null;
  }

  /**
   * Asks for photos. `screen: true` means "these are the rows on screen now": queued screen
   * loads for rows no longer on screen are dropped (so fast scrolling doesn't pile up requests).
   */
  want(emails: Iterable<string>, { screen = false }: { screen?: boolean } = {}) {
    if (!this.isOn()) return;
    const keys = new Set<string>();
    for (const raw of emails) {
      if (!raw || !raw.includes("@")) continue;
      keys.add(normalize(raw));
    }
    if (screen) {
      this.queue = this.queue.filter((q) => {
        if (!q.screen || keys.has(q.key)) return true;
        this.entries.delete(q.key);
        return false;
      });
    }
    for (const key of keys) {
      if (this.entries.has(key)) continue;
      this.entries.set(key, { state: "loading" });
      this.queue.unshift({ key, screen });
    }
    this.pump();
  }

  private pump() {
    while (this.active < this.max && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      let url = "";
      Promise.resolve()
        .then(() => this.urlFor(job.key))
        .then((u) => {
          if (!u) return null;
          url = u;
          return this.loader(u);
        })
        .then((bitmap) => {
          if (this.entries.get(job.key)?.state !== "loading") return; // reset meanwhile
          this.entries.set(job.key, bitmap ? { state: "ok", bitmap, url } : { state: "miss" });
        })
        .catch(() => {
          if (this.entries.get(job.key)?.state === "loading") this.entries.set(job.key, { state: "miss" });
        })
        .finally(() => {
          this.active--;
          this.changed();
          this.pump();
        });
    }
  }

  /** Forget everything (setting turned off, or photo size changed). */
  reset() {
    this.queue = [];
    this.entries.clear();
    this.changed();
  }

  /** Ask again for photos that weren't found (a repository's forge account became known). */
  forgetMisses() {
    let any = false;
    for (const [k, e] of this.entries) {
      if (e.state === "miss") {
        this.entries.delete(k);
        any = true;
      }
    }
    if (any) this.changed();
  }
}

function loadImage(url: string): Promise<ImageBitmap> {
  const img = new Image();
  img.crossOrigin = "anonymous"; // Gravatar sends CORS headers, so the canvas stays untainted
  img.referrerPolicy = "no-referrer";
  img.decoding = "async";
  img.src = url;
  return img.decode().then(() => createImageBitmap(img));
}

let size = avatarSize(typeof window === "undefined" ? 1 : window.devicePixelRatio || 1);
let pref: AvatarPref = typeof window === "undefined" ? "off" : getAvatarPref();
// Mock screenshots can force Gravatar-style photos on with "&photos" in the URL hash (dev only).
if (typeof window !== "undefined" && pref === "off" && !isTauri && /[#&]photos\b/.test(location.hash)) pref = "gravatar";

/**
 * Documentation-only domains (RFC 2606 / 6761) can't be real addresses, so there is no photo
 * to fetch. This also keeps the example repo (fictional @example.com authors) off the network.
 */
export function reservedEmail(email: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  return /(^|\.)example\.(com|net|org)$/.test(domain) || /\.(example|invalid|test|localhost)$/.test(domain) || domain === "localhost";
}

// ───────────── forge context ─────────────
// Which repositories (open tabs, by session id) an address appears in, and which of their remotes
// are on a connected account's server. The forge source asks only those servers, so a company
// address never goes to a server the repository doesn't use. Filled by useRepo (graph pages) and
// useForge (remote detection); the graph itself needs no change.

const tabAuthors = new Map<string, Map<string, string>>(); // session -> email -> a commit SHA
const tabRemotes = new Map<string, string[]>(); // session -> remotes on a connected account

const usesForge = () => pref === "forge" || pref === "forgeGravatar";

/** Graph rows loaded for a tab: remembers each author's address with one of their commits. */
export function noteAvatarAuthors(sessionId: string, rows: Iterable<{ email?: string | null; sha: string }>) {
  let m = tabAuthors.get(sessionId);
  if (!m) tabAuthors.set(sessionId, (m = new Map()));
  // Later pages overwrite: an older commit is more likely to be on the server already.
  for (const r of rows) if (r.email && r.email.includes("@")) m.set(normalize(r.email), r.sha);
}

/** A tab's remotes on a connected account (empty when none); set once detection finished. */
export function setAvatarRemotes(sessionId: string, urls: string[]) {
  const old = tabRemotes.get(sessionId);
  const next = [...new Set(urls)].sort();
  tabRemotes.set(sessionId, next);
  if (old && old.length === next.length && old.every((u, i) => u === next[i])) return;
  if (!usesForge()) return;
  // A remote or account gone: drop photos that may have come from it. New ones: retry misses.
  if (old?.some((u) => !next.includes(u))) avatars.reset();
  else avatars.forgetMisses();
}

/** The tab closed. */
export function dropAvatarTab(sessionId: string) {
  tabAuthors.delete(sessionId);
  const had = tabRemotes.get(sessionId)?.length;
  tabRemotes.delete(sessionId);
  if (had && usesForge()) avatars.reset();
}

/** Remotes and a commit SHA for an address; `pending` while a tab's detection hasn't finished. */
export function forgeContext(email: string): { remoteUrls: string[]; sha: string | null; pending: boolean } {
  const key = normalize(email);
  const urls = new Set<string>();
  let sha: string | null = null;
  let pending = false;
  for (const [id, authors] of tabAuthors) {
    const s = authors.get(key);
    if (!s) continue;
    const remotes = tabRemotes.get(id);
    if (!remotes) {
      pending = true;
      continue;
    }
    if (remotes.length && !sha) sha = s;
    for (const u of remotes) urls.add(u);
  }
  return { remoteUrls: [...urls], sha, pending };
}

async function resolveUrl(email: string): Promise<string | null> {
  const p = pref;
  if (p === "forge" || p === "forgeGravatar") {
    const ctx = forgeContext(email);
    if (ctx.remoteUrls.length) {
      try {
        const u = await forge.avatar({ email, sha: ctx.sha, remoteUrls: ctx.remoteUrls, size });
        if (u) return u;
      } catch {
        /* initials */
      }
    }
    // Still detecting a tab's remotes: a miss for now; setAvatarRemotes asks again.
    if (p === "forge" || ctx.pending) return null;
  }
  if (!isTauri) return mockAvatarUrl(email);
  return reservedEmail(email) ? null : gravatarUrl(email, size);
}

export const avatars = new AvatarStore(
  loadImage,
  (email) => (pref === "gravatar" ? (isTauri ? (reservedEmail(email) ? null : gravatarUrl(email, size)) : mockAvatarUrl(email)) : resolveUrl(email)),
  () => pref !== "off",
);

export function setAvatarPref(p: AvatarPref) {
  writeJson(AVATAR_KEY, p);
  pref = p;
  avatars.reset();
  window.dispatchEvent(new Event("ratatosk-settings"));
}

/** Call when devicePixelRatio changes; refetches only if the needed size changed. */
export function updateAvatarDpr(dpr: number) {
  const next = avatarSize(dpr);
  if (next === size) return;
  size = next;
  avatars.reset();
}

/** Re-renders the caller whenever photos load or the setting changes. */
export function useAvatarVersion(): number {
  return useSyncExternalStore(avatars.subscribe, avatars.getVersion);
}
