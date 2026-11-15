import { describe, expect, it, vi } from "vitest";
import { md5 } from "../core/md5";
import { avatarSize, AvatarStore, gravatarUrl } from "./avatars";

const bmp = {} as ImageBitmap;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("profile photos", () => {
  it("builds Gravatar URLs that 404 instead of a placeholder", () => {
    expect(gravatarUrl(" A@B.c ", 64)).toBe(`https://www.gravatar.com/avatar/${md5("a@b.c")}?s=64&d=404`);
    expect(avatarSize(2)).toBe(64);
    expect(avatarSize(3)).toBe(96);
  });

  it("does nothing while the setting is off", () => {
    const loader = vi.fn(async () => bmp);
    const s = new AvatarStore(loader, (e) => e, () => false);
    s.want(["a@x"]);
    expect(loader).not.toHaveBeenCalled();
    expect(s.get("a@x")).toBeUndefined();
  });

  it("loads once, caches hits and misses, and limits concurrency", async () => {
    const resolvers: ((ok: boolean) => void)[] = [];
    const loader = vi.fn(
      (url: string) =>
        new Promise<ImageBitmap>((res, rej) => {
          resolvers.push((ok) => (ok ? res(bmp) : rej(new Error(url))));
        }),
    );
    const s = new AvatarStore(loader, (e) => e, () => true, 2);
    s.want(["a@x", "b@x", "c@x"]);
    expect(loader).toHaveBeenCalledTimes(2);
    resolvers[0](true);
    resolvers[1](false);
    await flush();
    expect(loader).toHaveBeenCalledTimes(3);
    resolvers[2](true);
    await flush();
    const states = ["a@x", "b@x", "c@x"].map((e) => s.get(e)?.state).sort();
    expect(states).toEqual(["miss", "ok", "ok"]);
    s.want(["A@X", "b@x", "c@x"]);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("drops queued on-screen loads that scrolled away", () => {
    const loader = vi.fn(() => new Promise<ImageBitmap>(() => {}));
    const s = new AvatarStore(loader, (e) => e, () => true, 1);
    s.want(["a@x", "b@x", "c@x"], { screen: true });
    expect(loader).toHaveBeenCalledTimes(1);
    s.want(["d@x"], { screen: true });
    // a, b or c (whichever started) keeps loading; the two still queued are forgotten
    const queued = ["a@x", "b@x", "c@x"].filter((e) => s.get(e) === undefined);
    expect(queued).toHaveLength(2);
    expect(s.get("d@x")?.state).toBe("loading");
  });
});
