import { describe, expect, it } from "vitest";
import { baseName, DRIVES, isRootPath, isTopPath, isWindowsPath, joinPath, joinRelative, parentPath, pathCrumbs, relativeTo, samePath } from "./paths";

describe("paths: POSIX", () => {
  it("keeps the old behaviour", () => {
    expect(baseName("/home/dev/repo/")).toBe("repo");
    expect(baseName("/")).toBe("/");
    expect(joinPath("/", "a")).toBe("/a");
    expect(joinPath("/home/dev", "a")).toBe("/home/dev/a");
    expect(parentPath("/home/dev")).toBe("/home");
    expect(parentPath("/home")).toBe("/");
    expect(parentPath("/")).toBe("/");
    expect(isRootPath("/")).toBe(true);
    expect(pathCrumbs("/home/dev")).toEqual([
      { name: "home", path: "/home" },
      { name: "dev", path: "/home/dev" },
    ]);
    expect(joinRelative("/srv/app/", "libs/sub")).toBe("/srv/app/libs/sub");
    expect(relativeTo("/srv/app", "/srv/app/x/y")).toBe("x/y");
    expect(relativeTo("/srv/app", "/srv/other")).toBe("/srv/other");
    expect(samePath("/a/B", "/a/b")).toBe(false);
  });
});

describe("paths: Windows", () => {
  it("recognizes them", () => {
    expect(isWindowsPath("C:\\Users\\dev")).toBe(true);
    expect(isWindowsPath("c:/Users/dev")).toBe(true);
    expect(isWindowsPath("C:")).toBe(true);
    expect(isWindowsPath("\\\\srv\\share\\x")).toBe(true);
    expect(isWindowsPath(DRIVES)).toBe(true);
    expect(isWindowsPath("/home/dev")).toBe(false);
    expect(isWindowsPath("~/src")).toBe(false);
  });
  it("names, joins and climbs", () => {
    expect(baseName("C:\\Users\\dev\\proj\\")).toBe("proj");
    expect(baseName("D:\\")).toBe("D:");
    expect(joinPath("C:\\Users", "dev")).toBe("C:\\Users\\dev");
    expect(joinPath("C:\\", "Users")).toBe("C:\\Users");
    expect(joinPath(DRIVES, "D:")).toBe("D:\\");
    expect(parentPath("C:\\Users\\dev")).toBe("C:\\Users");
    expect(parentPath("C:\\Users")).toBe("C:\\");
    expect(parentPath("C:\\")).toBe(DRIVES);
    expect(parentPath(DRIVES)).toBe(DRIVES);
    expect(parentPath("\\\\srv\\share\\x")).toBe("\\\\srv\\share");
    expect(parentPath("\\\\srv\\share")).toBe("\\\\srv\\share");
    expect(isRootPath("C:\\")).toBe(true);
    expect(isRootPath(DRIVES)).toBe(true);
    expect(isRootPath("C:\\Users")).toBe(false);
    // a drive root can still go up (to the drive list); the drive list and a UNC share cannot
    expect(isTopPath("C:\\")).toBe(false);
    expect(isTopPath(DRIVES)).toBe(true);
    expect(isTopPath("\\\\srv\\share")).toBe(true);
    expect(isTopPath("/")).toBe(true);
    expect(isTopPath("/home")).toBe(false);
  });
  it("makes breadcrumbs", () => {
    expect(pathCrumbs("C:\\Users\\dev")).toEqual([
      { name: "C:", path: "C:\\" },
      { name: "Users", path: "C:\\Users" },
      { name: "dev", path: "C:\\Users\\dev" },
    ]);
    expect(pathCrumbs("D:\\")).toEqual([{ name: "D:", path: "D:\\" }]);
    expect(pathCrumbs(DRIVES)).toEqual([]);
  });
  it("joins what git prints and compares loosely", () => {
    expect(joinRelative("C:\\work\\app", "libs/sub")).toBe("C:\\work\\app\\libs\\sub");
    expect(joinRelative("C:\\", "x")).toBe("C:\\x");
    expect(relativeTo("C:\\work\\app", "C:\\work\\app\\a\\b")).toBe("a\\b");
    expect(relativeTo("C:\\work\\app", "C:\\work\\apple")).toBe("C:\\work\\apple");
    expect(samePath("C:\\Work\\App\\", "c:/work/app")).toBe(true);
    expect(samePath("C:\\a", "C:\\b")).toBe(false);
  });
});
