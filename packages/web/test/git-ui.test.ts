import { REPO_NAME, validIdentity } from "@factory/core";
import { describe, expect, it } from "vitest";
import { canInit, doneText, fixLabel, identityProblem, initIssues, ownerChoices, repoNameFrom, repoNameProblem } from "../src/git-ui";

describe("fixLabel", () => {
  it("names each step, and names the branch for a push", () => {
    expect(fixLabel("create-repo", "main")).toBe("Create a private GitHub repo");
    expect(fixLabel("push-branch", "main")).toBe("Push main to origin");
    expect(fixLabel("push-branch", "trunk")).toBe("Push trunk to origin");
    expect(fixLabel("set-identity", "main")).toBe("Set git name and email");
    expect(fixLabel("setup-credentials", "main")).toBe("Set up GitHub sign-in");
  });
});

describe("doneText", () => {
  it("says what was done, and for a new repository that nothing is pushed yet", () => {
    expect(doneText({ fix: "create-repo", result: { owner: "octocat", name: "ra-tool", url: "u" } })).toBe("Created the private repository octocat/ra-tool and added it as origin. Nothing is pushed yet.");
    expect(doneText({ fix: "set-identity", result: { name: "A", email: "a@b.co" } })).toBe("Saved your git name and email.");
    expect(doneText({ fix: "setup-credentials", result: { output: "x" } })).toBe("Set up GitHub sign-in for git.");
  });

  it("counts the commits that were pushed, in the singular too", () => {
    expect(doneText({ fix: "push-branch", result: { remote: "r", branch: "main", commits: 2 } })).toBe("Pushed main to origin: 2 commits.");
    expect(doneText({ fix: "push-branch", result: { remote: "r", branch: "trunk", commits: 1 } })).toBe("Pushed trunk to origin: 1 commit.");
  });

  it("uses no dashes or semicolons", () => {
    for (const d of [
      doneText({ fix: "create-repo", result: { owner: "o", name: "n", url: "u" } }),
      doneText({ fix: "push-branch", result: { remote: "r", branch: "b", commits: 3 } }),
      doneText({ fix: "set-identity", result: { name: "n", email: "e" } }),
      doneText({ fix: "setup-credentials", result: { output: "" } }),
    ]) {
      expect(d).not.toMatch(/[\u2013\u2014;]/);
    }
  });
});

describe("repoNameFrom", () => {
  it("is the folder's name, with what GitHub does not allow in a name turned into a dash", () => {
    expect(repoNameFrom("/Users/me/RA_TOOL")).toBe("RA_TOOL");
    expect(repoNameFrom("/Users/me/my project")).toBe("my-project");
    expect(repoNameFrom("/Users/me/café app!")).toBe("caf-app");
    expect(repoNameFrom("/Users/me/code/app/")).toBe("app");
  });

  it("does not start with a dot or a dash, and is never over the length GitHub allows", () => {
    expect(repoNameFrom("/a/.hidden")).toBe("hidden");
    expect(repoNameFrom("/a/-x")).toBe("x");
    expect(repoNameFrom(`/a/${"x".repeat(150)}`)).toHaveLength(100);
    expect(repoNameFrom("/")).toBe("");
  });

  it("always gives a name the rule accepts, or nothing", () => {
    for (const folder of ["/a/b c", "/a/x!y", "/a/..", "/a/.a.b", "/a/éé", "/a/ok_name-1.2"]) {
      const name = repoNameFrom(folder);
      if (name !== "") expect(repoNameProblem(name), folder).toBeNull();
    }
  });
});

describe("repoNameProblem", () => {
  it("agrees with the rule the server applies, on every name tried", () => {
    for (const name of ["a", "my-tool", "My_Tool.v2", "x".repeat(100), "x".repeat(101), "", "a b", "a/b", "..", ".", "a;b", "café", ".hidden", "-x"]) {
      const server = REPO_NAME.test(name) && name !== "." && name !== "..";
      expect(repoNameProblem(name) === null, JSON.stringify(name)).toBe(server);
    }
  });
});

describe("identityProblem", () => {
  it("agrees with the rule the server applies, on every name and email tried", () => {
    const names = ["Ada Lovelace", "A", "", "   ", "x".repeat(100), "x".repeat(101), "Line\nBreak", "Tab\there", "Renée"];
    const emails = ["ada@example.com", "a@b.co", "", "nope", "a b@c.de", "<a@b.co>", "a@b", `${"x".repeat(250)}@b.co`, "x@y.z", "a@b.c\nd"];
    for (const n of names) for (const e of emails) expect(identityProblem(n, e) === null, JSON.stringify([n, e])).toBe(validIdentity(n, e) === null);
  });

  it("says which of the two is wrong", () => {
    expect(identityProblem("", "a@b.co")).toContain("name");
    expect(identityProblem("Ada", "nope")).toContain("email");
  });
});

describe("ownerChoices", () => {
  it("lists the person's own account first, then their organisations, once each", () => {
    expect(ownerChoices({ login: "octocat", orgs: ["MoveoTech", "acme"] })).toEqual(["octocat", "MoveoTech", "acme"]);
    expect(ownerChoices({ login: "octocat", orgs: ["octocat", "acme"] })).toEqual(["octocat", "acme"]);
  });

  it("lists nothing when nobody is signed in", () => {
    expect(ownerChoices({ login: null, orgs: ["acme"] })).toEqual([]);
  });
});

describe("initIssues", () => {
  const ok = { blocked: null, tooMany: false, limit: 20000, big: [], nested: [], findings: [], identity: true, identityMaybe: false };

  it("finds nothing wrong with a folder that can be committed as it is", () => {
    expect(initIssues(ok)).toEqual([]);
    expect(canInit(ok)).toBe(true);
  });

  it("says only why a folder is blocked, because nothing else matters then", () => {
    const issues = initIssues({ ...ok, blocked: "This is your home folder", identity: false, tooMany: true });
    expect(issues).toEqual([{ text: "This is your home folder", blocking: true }]);
    expect(canInit({ ...ok, blocked: "x" })).toBe(false);
  });

  it("says there are too many files, and that files are too big, in the singular and the plural", () => {
    expect(initIssues({ ...ok, tooMany: true, limit: 20000 })[0]?.text).toContain("more than 20000 files to commit, which is too many");
    expect(initIssues({ ...ok, big: ["a.bin"] })[0]?.text).toBe("1 file is too big for GitHub: a.bin. Add it to .gitignore, then try again.");
    expect(initIssues({ ...ok, big: ["a", "b", "c", "d"] })[0]?.text).toBe("4 files are too big for GitHub: a, b, c. Add them to .gitignore, then try again.");
  });

  it("names where something that looks like a secret is, up to five places, and never what it is", () => {
    const f = (path: string, line: number) => ({ path, line, rule: "github-token" });
    const one = initIssues({ ...ok, findings: [f("src/a.ts", 4)] })[0]?.text;
    expect(one).toBe("Something that looks like a secret was found in 1 file: src/a.ts line 4 (github-token). Remove it, or add the file to .gitignore, then try again.");
    const many = initIssues({ ...ok, findings: [f("a", 1), f("a", 2), f("b", 3), f("c", 4), f("d", 5), f("e", 6), f("f", 7)] })[0]?.text;
    expect(many).toContain("in 6 files:");
    expect(many).toContain("d line 5");
    expect(many).not.toContain("e line 6");
    expect(many).toContain("and more");
  });

  it("lists two rules that match the same line as one place, and the same rule on two lines as two", () => {
    const text = initIssues({
      ...ok,
      findings: [
        { path: ".env", line: 1, rule: "github-token" },
        { path: ".env", line: 1, rule: "env-secret-assignment" },
        { path: ".env", line: 2, rule: "github-token" },
      ],
    })[0]?.text;
    expect(text).toContain("in 1 file: .env line 1 (github-token, env-secret-assignment), .env line 2 (github-token).");
    // Six lines of the same file are six places, and five are shown.
    const six = initIssues({ ...ok, findings: [1, 2, 3, 4, 5, 6].map((line) => ({ path: "a", line, rule: "r" })) })[0]?.text;
    expect(six).toContain("a line 5 (r) and more");
    expect(six).not.toContain("a line 6");
    expect(initIssues({ ...ok, findings: [1, 2, 3, 4, 5].map((line) => ({ path: "a", line, rule: "r" })) })[0]?.text).not.toContain("and more");
    // Six findings that make up only two places do not hide anything.
    const merged = [1, 2, 3].flatMap((i) => ["x", "y"].map((rule) => ({ path: "a", line: i <= 2 ? 1 : 2, rule: `${rule}${i}` })));
    expect(initIssues({ ...ok, findings: merged })[0]?.text).not.toContain("and more");
  });

  it("names a git repository inside, in the singular and the plural, and says it stops the first commit", () => {
    const one = initIssues({ ...ok, nested: ["sub"] });
    expect(one).toEqual([
      { text: "1 folder inside is a git repository of its own: sub. git would keep only an empty link to it, and none of the files. Move it out, or add it to .gitignore, then try again.", blocking: true },
    ]);
    const many = initIssues({ ...ok, nested: ["a", "b", "c", "d"] })[0];
    expect(many?.text).toContain("4 folders inside are a git repository of its own: a, b, c.");
    expect(many?.text).toContain("empty link to them");
    expect(canInit({ ...ok, nested: ["sub"] })).toBe(false);
  });

  it("warns, without stopping anything, when there is no name and email yet but git's settings may add one inside the folder", () => {
    const issues = initIssues({ ...ok, identity: false, identityMaybe: true });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ needsIdentity: true, blocking: false });
    expect(issues[0]?.text).toContain("add them for some folders");
    expect(canInit({ ...ok, identity: false, identityMaybe: true })).toBe(true);
  });

  it("does not let a warning hide a problem that does stop the first commit", () => {
    const both = initIssues({ ...ok, identity: false, identityMaybe: true, nested: ["sub"] });
    expect(both.map((i) => i.blocking)).toEqual([true, false]);
    expect(canInit({ ...ok, identity: false, identityMaybe: true, nested: ["sub"] })).toBe(false);
  });

  it("says git has no name and email, and marks it as something the screen can set", () => {
    expect(initIssues({ ...ok, identity: false })).toEqual([{ text: "git has no name and email to make the first commit with.", needsIdentity: true, blocking: true }]);
    expect(initIssues({ ...ok, findings: [{ path: "a", line: 1, rule: "r" }], identity: false }).map((i) => i.needsIdentity === true)).toEqual([false, true]);
    expect(canInit({ ...ok, identity: false })).toBe(false);
  });

  it("uses no dashes or semicolons", () => {
    const all = initIssues({ blocked: null, tooMany: true, limit: 9, big: ["x"], nested: ["n"], findings: [{ path: "p", line: 1, rule: "r" }], identity: false, identityMaybe: true });
    for (const i of all) expect(i.text).not.toMatch(/[\u2013\u2014;]/);
  });
});
