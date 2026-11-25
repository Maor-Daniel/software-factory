/** Where the API token is kept in the browser, and how it gets there. */
export const TOKEN_KEY = "factory.token";

/** The part of a browser's storage this needs. A test passes a plain object with the same three methods. */
export interface TokenStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/**
 * The token is remembered across tabs and restarts, so opening the address again, or in a new tab, does not ask for it again.
 * A browser that will not store anything for a page (a private window, say) gets it for the tab only, and without either the page
 * still works until it is reloaded.
 */
export interface TokenStores {
  remember: TokenStore | null;
  tab: TokenStore | null;
}

/** The token in a fragment like "#token=abc", or null. */
export function tokenFromHash(hash: string): string | null {
  const match = /(?:^|[#&])token=([^&]+)/.exec(hash);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** The stored token, looking in the long-lived store first and then the tab's own. Storage that throws is the same as storage that is empty. */
export function readToken(stores: TokenStores): string | null {
  for (const store of [stores.remember, stores.tab]) {
    try {
      const token = store?.getItem(TOKEN_KEY);
      if (token) return token;
    } catch {
      // try the next one
    }
  }
  return null;
}

/** Keep a token. It goes to the long-lived store, or to the tab's own when that one refuses, and never to both. */
export function saveToken(token: string, stores: TokenStores): void {
  try {
    stores.remember?.setItem(TOKEN_KEY, token);
    stores.tab?.removeItem(TOKEN_KEY);
    if (stores.remember) return;
  } catch {
    // fall through to the tab's own store
  }
  try {
    stores.tab?.setItem(TOKEN_KEY, token);
  } catch {
    // nowhere to keep it
  }
}

/** Throw the token away, from everywhere it could be. */
export function forgetToken(stores: TokenStores): void {
  for (const store of [stores.remember, stores.tab]) {
    try {
      store?.removeItem(TOKEN_KEY);
    } catch {
      // nothing to do
    }
  }
}

/** The browser's own stores. Reading them can throw when storage is blocked, so each is looked up on its own. */
export function browserStores(): TokenStores {
  const get = (name: "localStorage" | "sessionStorage"): TokenStore | null => {
    try {
      return window[name];
    } catch {
      return null;
    }
  };
  return { remember: get("localStorage"), tab: get("sessionStorage") };
}
