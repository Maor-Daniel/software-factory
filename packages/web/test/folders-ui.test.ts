import { describe, expect, it } from "vitest";
import { FILTER_FROM, childPath, crumbs, filterFolders, foldersUrl, summary } from "../src/folders-ui";

const f = (name: string) => ({ name, git: false, link: false });
const listing = (over: Partial<Parameters<typeof summary>[1]> = {}) => ({ folders: [f("a"), f("b"), f("c")], hiddenCount: 0, truncated: false, ...over });

describe("foldersUrl", () => {
  it("asks for the home folder when there is no path, and escapes the path when there is one", () => {
    expect(foldersUrl("", false)).toBe("/api/folders");
    expect(foldersUrl("", true)).toBe("/api/folders?hidden=1");
    expect(foldersUrl("/Users/me/my app", false)).toBe("/api/folders?path=%2FUsers%2Fme%2Fmy+app");
    expect(foldersUrl("/a&b=c?d#e", true)).toBe("/api/folders?path=%2Fa%26b%3Dc%3Fd%23e&hidden=1");
  });
});

describe("childPath", () => {
  it("adds a name to a path, and does not double the slash at the top of the disk", () => {
    expect(childPath("/Users/me", "code")).toBe("/Users/me/code");
    expect(childPath("/", "Users")).toBe("/Users");
  });
});

describe("crumbs", () => {
  it("gives the top of the disk and a step for each folder, each with the path that leads to it", () => {
    expect(crumbs("/Users/me/code")).toEqual([
      { label: "/", path: "/" },
      { label: "Users", path: "/Users" },
      { label: "me", path: "/Users/me" },
      { label: "code", path: "/Users/me/code" },
    ]);
    expect(crumbs("/")).toEqual([{ label: "/", path: "/" }]);
  });

  it("keeps a folder name that has spaces or dots as one step", () => {
    expect(crumbs("/a b/c.d/.e").map((c) => c.label)).toEqual(["/", "a b", "c.d", ".e"]);
  });
});

describe("filterFolders", () => {
  const all = [f("Backend"), f("front-end"), f("docs")];
  it("keeps the folders whose name contains the text, whatever the capital letters", () => {
    expect(filterFolders(all, "END").map((x) => x.name)).toEqual(["Backend", "front-end"]);
    expect(filterFolders(all, "  doc ").map((x) => x.name)).toEqual(["docs"]);
    expect(filterFolders(all, "back").map((x) => x.name)).toEqual(["Backend"]);
    expect(filterFolders(all, "zzz")).toEqual([]);
  });
  it("keeps everything when nothing is typed", () => {
    expect(filterFolders(all, "")).toBe(all);
    expect(filterFolders(all, "   ")).toBe(all);
  });
  it("starts offering a filter when the list is long enough to want one", () => {
    expect(FILTER_FROM).toBe(8);
  });
});

describe("summary", () => {
  it("counts the folders, in the singular too", () => {
    expect(summary(3, listing(), "")).toBe("3 folders.");
    expect(summary(1, listing({ folders: [f("a")] }), "")).toBe("1 folder.");
    expect(summary(0, listing({ folders: [] }), "")).toBe("No folders here.");
    expect(summary(3, listing(), "   ")).toBe("3 folders.");
  });
  it("says how many match when something is typed", () => {
    expect(summary(2, listing(), "a")).toBe("2 of 3 folders match.");
    expect(summary(1, listing({ folders: [f("a")] }), "a")).toBe("1 of 1 folder match.");
    expect(summary(0, listing(), "zzz")).toBe("0 of 3 folders match.");
  });
  it("says what was left out", () => {
    expect(summary(3, listing({ hiddenCount: 1 }), "")).toBe("3 folders. 1 hidden folder is not shown.");
    expect(summary(3, listing({ hiddenCount: 4 }), "")).toBe("3 folders. 4 hidden folders are not shown.");
    expect(summary(3, listing({ truncated: true }), "")).toBe("3 folders. That is only the start of a long list, so type the path to go further.");
    expect(summary(3, listing({ truncated: true, hiddenCount: 2 }), "")).toContain("2 hidden folders are not shown");
  });
});
