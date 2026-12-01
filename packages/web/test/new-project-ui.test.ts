import { describe, expect, it } from "vitest";
import { MAX_IDEA, ideaProblem, newProjectNameProblem, readParent, saveParent, startSteps } from "../src/new-project-ui";

describe("newProjectNameProblem", () => {
  it("takes what a project and a repository can both be called", () => {
    for (const ok of ["photos", "a", "My-App_2.0", "x".repeat(100)]) expect(newProjectNameProblem(ok), ok).toBeNull();
  });
  it("refuses the rest", () => {
    for (const bad of ["", ".hidden", "-x", "a b", "a/b", "../x", "x.git", "x".repeat(101)]) expect(newProjectNameProblem(bad), bad).not.toBeNull();
  });
});

describe("ideaProblem", () => {
  it("allows nothing and a long text, and refuses one past the limit", () => {
    expect(ideaProblem("")).toBeNull();
    expect(ideaProblem("x".repeat(MAX_IDEA))).toBeNull();
    expect(ideaProblem("x".repeat(MAX_IDEA + 1))).toContain("4000");
  });
});

describe("startSteps", () => {
  it("names the folder, the repository and each step, with one slash between", () => {
    const steps = startSteps("octocat", "photos", "/Users/me/code/");
    expect(steps).toHaveLength(5);
    expect(steps[0]).toContain("/Users/me/code/photos");
    expect(steps[2]).toContain("private GitHub repository octocat/photos");
  });
});

describe("parent folder memory", () => {
  it("keeps the last parent, and copes with a browser that keeps nothing", () => {
    const data = new Map<string, string>();
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k) };
    expect(readParent(store)).toBe("");
    saveParent(store, "/Users/me/code");
    expect(readParent(store)).toBe("/Users/me/code");
    const broken = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); }, removeItem: () => {} };
    expect(readParent(broken)).toBe("");
    expect(() => saveParent(broken, "x")).not.toThrow();
    expect(readParent(null)).toBe("");
  });
});
