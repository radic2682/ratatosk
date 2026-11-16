// Optional profile photos (settings menu: 프로필 사진). Off by default: Ratatosk makes no network
// requests besides update checks unless the user turns this on. When on, photos come from
// Gravatar (md5 of the address, d=404 so a missing photo is a clean miss). Loaded images are
// kept in memory for the session; misses are remembered so nothing is fetched twice.
import { useSyncExternalStore } from "react";
import { isTauri } from "../bridge";
import { mockAvatarUrl } from "../bridge/mock/avatars";
import { gravatarHash } from "../core/md5";
import { readJson, writeJson } from "../core/storage";

export type AvatarPref = "off" | "gravatar";
export const AVATAR_KEY = "ratatosk.avatars";

export const getAvatarPref = (): AvatarPref => (readJson<AvatarPref>(AVATAR_KEY, "off") === "gravatar" ? "gravatar" : "off");

/** Photo size to ask for: 2x the 21px node (and 32px header) is crisp; 3x screens get 96. */
export const avatarSize = (dpr: number) => (dpr > 2 ? 96 : 64);

export const gravatarUrl = (email: string, size: number) => `https://www.gravatar.com/avatar/${gravatarHash(email)}?s=${size}&d=404`;

export type AvatarEntry = { state: "loading" } | { state: "ok"; bitmap: ImageBitmap; url: string } | { state: "miss" };

type Loader = (url: string) => Promise<ImageBitmap>;

const normalize = (email: string) => email.trim().toLowerCase();

export class AvatarStore {
  private entries = new Map<string, AvatarEntry>();
  /** Waiting loads, newest first; `screen` ones are dropped when they scroll away. */
  private queue: { key: string; url: string; screen: boolean }[] = [];
  private active = 0;
  private listeners = new Set<() => void>();
  private pending = false;
  version = 0;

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
      const url = this.urlFor(key);
      if (url instanceof Promise) {
        // Async source (the dev mock): queue once the URL is known.
        this.entries.set(key, { state: "loading" });
        void url.then((u) => {
          if (this.entries.get(key)?.state !== "loading") return;
          if (!u) {
            this.entries.set(key, { state: "miss" });
            this.changed();
          } else {
            this.queue.unshift({ key, url: u, screen: false });
            this.pump();
          }
        });
        continue;
      }
      if (!url) {
        this.entries.set(key, { state: "miss" });
        continue;
      }
      this.entries.set(key, { state: "loading" });
      this.queue.unshift({ key, url, screen });
    }
    this.pump();
  }

  private pump() {
    while (this.active < this.max && this.queue.length) {
      const job = this.queue.shift()!;
      this.active++;
      this.loader(job.url)
        .then((bitmap) => this.entries.set(job.key, { state: "ok", bitmap, url: job.url }))
        .catch(() => this.entries.set(job.key, { state: "miss" }))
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
// Mock screenshots can force photos on with "&photos" in the URL hash (dev only).
let on = typeof window === "undefined" ? false : getAvatarPref() === "gravatar" || (!isTauri && /[#&]photos\b/.test(location.hash));

/**
 * Documentation-only domains (RFC 2606 / 6761) can't be real addresses, so there is no photo
 * to fetch. This also keeps the example repo (fictional @example.com authors) off the network.
 */
export function reservedEmail(email: string): boolean {
  const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
  return /(^|\.)example\.(com|net|org)$/.test(domain) || /\.(example|invalid|test|localhost)$/.test(domain) || domain === "localhost";
}

export const avatars = new AvatarStore(
  loadImage,
  (email) => (isTauri ? (reservedEmail(email) ? null : gravatarUrl(email, size)) : mockAvatarUrl(email)),
  () => on,
);

export function setAvatarPref(p: AvatarPref) {
  writeJson(AVATAR_KEY, p);
  on = p === "gravatar";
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
