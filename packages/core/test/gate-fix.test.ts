import { describe, expect, it } from "vitest";
import { credentialFix } from "../src";

describe("credentialFix", () => {
  it("offers the GitHub CLI's git sign-in for an address at github.com, with or without a user name in it", () => {
    for (const origin of ["https://github.com/acme/web.git", "http://github.com/acme/web", "https://someone@github.com/acme/web.git", "HTTPS://GITHUB.COM/acme/web.git"]) {
      expect(credentialFix(origin), origin).toBe("setup-credentials");
    }
  });

  it("offers nothing for any other host, an ssh address or a path, which the GitHub CLI cannot set up", () => {
    for (const origin of ["https://gitlab.com/acme/web.git", "https://github.com.evil.example/acme/web.git", "https://evil.example/github.com/acme", "https://127.0.0.1:1/acme/web.git", "git@github.com:acme/web.git", "ssh://git@github.com/acme/web.git", "github.com/acme/web", "ftp://github.com/acme/web", "/srv/git/web.git", ""]) {
      expect(credentialFix(origin), origin).toBeUndefined();
    }
  });
});
