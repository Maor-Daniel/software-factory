import { describe, expect, it } from "vitest";
import { TOKEN_KEY, type TokenStore, forgetToken, readToken, saveToken, tokenFromHash } from "../src/token";

/** A browser store that is a plain map, or one that refuses everything the way a blocked one does. */
function store(initial: Record<string, string> = {}): TokenStore & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}
const blocked: TokenStore = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
  removeItem: () => {
    throw new Error("blocked");
  },
};

describe("tokenFromHash", () => {
  it("takes the token out of the fragment the factory prints", () => {
    expect(tokenFromHash("#token=abc123")).toBe("abc123");
    expect(tokenFromHash("#/skills&token=abc123")).toBe("abc123");
    expect(tokenFromHash("#token=a%2Bb%3D")).toBe("a+b=");
    expect(tokenFromHash("#token=abc&x=1")).toBe("abc");
  });
  it("says nothing when there is none, or it cannot be read", () => {
    for (const hash of ["", "#", "#/skills", "#token=", "#mytoken=abc", "#token=%E0%A4%A"]) expect(tokenFromHash(hash), hash).toBeNull();
  });
});

describe("remembering the token", () => {
  it("keeps it in the long-lived store, so the plain address works in a new tab, and not in the tab's own", () => {
    const remember = store();
    const tab = store({ [TOKEN_KEY]: "old-from-this-tab" });
    saveToken("fresh", { remember, tab });
    expect(remember.data.get(TOKEN_KEY)).toBe("fresh");
    expect(tab.data.has(TOKEN_KEY)).toBe(false);
    expect(readToken({ remember, tab })).toBe("fresh");
  });

  it("falls back to the tab's own store when the long-lived one refuses, so a private window still works until it is closed", () => {
    const tab = store();
    saveToken("fresh", { remember: blocked, tab });
    expect(tab.data.get(TOKEN_KEY)).toBe("fresh");
    expect(readToken({ remember: blocked, tab })).toBe("fresh");
  });

  it("falls back to the tab's own store when there is no long-lived one at all", () => {
    const tab = store();
    saveToken("fresh", { remember: null, tab });
    expect(readToken({ remember: null, tab })).toBe("fresh");
  });

  it("does not fail when nothing will keep it", () => {
    expect(() => saveToken("fresh", { remember: blocked, tab: blocked })).not.toThrow();
    expect(() => saveToken("fresh", { remember: null, tab: null })).not.toThrow();
    expect(readToken({ remember: blocked, tab: null })).toBeNull();
  });

  it("reads the long-lived store first, then the tab's, and ignores an empty value", () => {
    expect(readToken({ remember: store({ [TOKEN_KEY]: "long" }), tab: store({ [TOKEN_KEY]: "tab" }) })).toBe("long");
    expect(readToken({ remember: store(), tab: store({ [TOKEN_KEY]: "tab" }) })).toBe("tab");
    expect(readToken({ remember: store({ [TOKEN_KEY]: "" }), tab: store({ [TOKEN_KEY]: "tab" }) })).toBe("tab");
    expect(readToken({ remember: store(), tab: store() })).toBeNull();
    // A token from an older version of the page, kept for the tab only, is still found.
    expect(readToken({ remember: blocked, tab: store({ [TOKEN_KEY]: "older" }) })).toBe("older");
  });
});

describe("forgetToken", () => {
  it("removes the token from everywhere it could be, even past a store that refuses", () => {
    const remember = store({ [TOKEN_KEY]: "a" });
    const tab = store({ [TOKEN_KEY]: "b" });
    forgetToken({ remember, tab });
    expect(readToken({ remember, tab })).toBeNull();

    const tab2 = store({ [TOKEN_KEY]: "b" });
    forgetToken({ remember: blocked, tab: tab2 });
    expect(tab2.data.size).toBe(0);
    expect(() => forgetToken({ remember: null, tab: null })).not.toThrow();
  });
});
