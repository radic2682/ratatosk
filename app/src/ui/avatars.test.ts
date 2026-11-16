import { describe, expect, it, vi } from "vitest";
import { md5 } from "../core/md5";
import { avatars, avatarSize, AvatarStore, dropAvatarTab, forgeContext, gravatarUrl, noteAvatarAuthors, setAvatarPref, setAvatarRemotes } from "./avatars";
import { setForgeApi, type AvatarQuery, type ForgeApi } from "../forge/api";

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
    await flush();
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
    await flush();
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it("drops queued on-screen loads that scrolled away", async () => {
    const loader = vi.fn(() => new Promise<ImageBitmap>(() => {}));
    const s = new AvatarStore(loader, (e) => e, () => true, 1);
    s.want(["a@x", "b@x", "c@x"], { screen: true });
    await flush();
    expect(loader).toHaveBeenCalledTimes(1);
    s.want(["d@x"], { screen: true });
    // a, b or c (whichever started) keeps loading; the two still queued are forgotten
    const queued = ["a@x", "b@x", "c@x"].filter((e) => s.get(e) === undefined);
    expect(queued).toHaveLength(2);
    expect(s.get("d@x")?.state).toBe("loading");
  });

  it("runs an async source only for loads that start, so it is limited too", async () => {
    const urlFor = vi.fn(async (e: string) => (e.startsWith("n") ? null : e));
    const loader = vi.fn(() => new Promise<ImageBitmap>(() => {}));
    const s = new AvatarStore(loader, urlFor, () => true, 1);
    s.want(["a@x", "b@x", "no@x"], { screen: true }); // newest first: no@x, then b@x
    await flush();
    expect(urlFor).toHaveBeenCalledTimes(2); // the miss frees its slot; the next one hangs
    s.want(["z@x"], { screen: true });
    await flush();
    expect(urlFor).toHaveBeenCalledTimes(2);
    expect(s.get("no@x")?.state).toBe("miss");
    s.forgetMisses();
    expect(s.get("no@x")).toBeUndefined();
  });
});

describe("photos from connected accounts", () => {
  const calls: AvatarQuery[] = [];
  const fake = { avatar: async (q: AvatarQuery) => (calls.push(q), q.email === "ann@corp.example" ? "data:image/png;base64,AA" : null) } as unknown as ForgeApi;

  it("sends an address only with the remotes of the tabs it appears in", async () => {
    setForgeApi(fake);
    noteAvatarAuthors("t1", [
      { email: "Ann@Corp.example", sha: "a1" },
      { email: "ann@corp.example", sha: "a0" },
    ]);
    noteAvatarAuthors("t2", [{ email: "bob@home.example", sha: "b1" }]);
    expect(forgeContext("ann@corp.example")).toEqual({ remoteUrls: [], sha: null, pending: true });
    setAvatarRemotes("t1", ["git@git.corp.example:team/app.git"]);
    setAvatarRemotes("t2", ["git@github.com:me/dots.git"]);
    expect(forgeContext("ann@corp.example")).toEqual({ remoteUrls: ["git@git.corp.example:team/app.git"], sha: "a0", pending: false });
    expect(forgeContext("bob@home.example").remoteUrls).toEqual(["git@github.com:me/dots.git"]);
    // Not seen in any open repository: nothing to ask.
    expect(forgeContext("eve@corp.example")).toEqual({ remoteUrls: [], sha: null, pending: false });
    dropAvatarTab("t2");
    expect(forgeContext("bob@home.example").remoteUrls).toEqual([]);
    dropAvatarTab("t1");
    setForgeApi(null);
  });

  it("asks the backend and never falls back to Gravatar in the account-only mode", async () => {
    setForgeApi(fake);
    calls.length = 0;
    setAvatarPref("forge");
    noteAvatarAuthors("t3", [
      { email: "ann@corp.example", sha: "a1" },
      { email: "zed@corp.example", sha: "z1" },
    ]);
    setAvatarRemotes("t3", ["git@git.corp.example:team/app.git"]);
    // jsdom can't decode images: the store's loader fails, but the lookups are what matter here.
    avatars.want(["ann@corp.example", "zed@corp.example", "eve@corp.example"]);
    await flush();
    await flush();
    expect(calls.map((c) => c.email).sort()).toEqual(["ann@corp.example", "zed@corp.example"]);
    expect(calls[0].remoteUrls).toEqual(["git@git.corp.example:team/app.git"]);
    expect(avatars.get("eve@corp.example")?.state).toBe("miss");
    setAvatarPref("off");
    dropAvatarTab("t3");
    setForgeApi(null);
  });
});
