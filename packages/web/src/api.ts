import { browserTabEnv, shareAcrossTabs, shareWithinTab, type Subscribe } from "./shared-events";
import { SseParser, type SseMessage } from "./sse";
import { browserStores, forgetToken, readToken, saveToken, tokenFromHash } from "./token";

/** Said on the window when the server turns the token down, so the app can ask for a new one instead of showing errors. */
export const UNAUTHORIZED_EVENT = "factory:unauthorized";

/**
 * `factory serve` and `factory open` give a URL like http://127.0.0.1:4400/#token=... . Fragments are never sent to the
 * server, so the token stays out of server logs and Referer headers. It is kept in the browser, so the plain address works
 * afterwards, and it is removed from the address bar.
 */
export function captureToken(): string | null {
  const stores = browserStores();
  const fresh = tokenFromHash(window.location.hash);
  if (fresh) {
    saveToken(fresh, stores);
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return readToken(stores);
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Stable error code from the server, e.g. "skill-conflict". */
    readonly code?: string,
  ) {
    super(message);
  }
}

function authHeaders(): Record<string, string> {
  const token = readToken(browserStores());
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function parse<T>(res: Response): Promise<T> {
  if (res.status === 401) {
    // The token this page has is not the server's. It was changed, or this is another factory's address, so it is no use to keep.
    forgetToken(browserStores());
    window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
  }
  if (!res.ok) {
    let message = res.statusText;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      message = body.error ?? message;
      code = body.code;
    } catch {
      // keep statusText
    }
    throw new ApiError(res.status, message, code);
  }
  return (await res.json()) as T;
}

export async function api<T>(path: string, signal?: AbortSignal): Promise<T> {
  return parse<T>(await fetch(path, { headers: authHeaders(), signal }));
}

export async function send<T>(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  return parse<T>(
    await fetch(path, {
      method,
      headers: { ...authHeaders(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    }),
  );
}

/** A file from the API as bytes, with the token. An <img> or <a> cannot send one, so pictures and files are fetched here and shown from a local blob. */
export async function fetchBlob(path: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(path, { headers: authHeaders(), signal });
  // An error comes as JSON with the reason in it, even from a route that otherwise hands out a file.
  if (!res.ok) return parse<never>(res);
  return res.blob();
}

/** POST a form (a file upload). The browser sets the content type, with the boundary, so it is not set here. */
export async function sendForm<T>(path: string, form: FormData): Promise<T> {
  return parse<T>(await fetch(path, { method: "POST", headers: authHeaders(), body: form }));
}

/**
 * Read /api/events from the server. EventSource cannot send an Authorization header, so this reads the stream
 * with fetch(). Reconnects with a short backoff until `signal` aborts. The promise settles when that is over for good,
 * which is also when the server turns the token down.
 */
async function connectEvents(onMessage: (m: SseMessage) => void, onStatus: (connected: boolean) => void, signal: AbortSignal): Promise<void> {
  let delay = 1000;
  while (!signal.aborted) {
    try {
      const res = await fetch("/api/events", { headers: authHeaders(), signal });
      if (res.status === 401) {
        // Retrying with a token the server has turned down would only repeat it.
        forgetToken(browserStores());
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        return;
      }
      if (!res.ok || !res.body) throw new ApiError(res.status, res.statusText);
      onStatus(true);
      delay = 1000;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const m of parser.push(decoder.decode(value, { stream: true }))) onMessage(m);
      }
    } catch {
      // fall through to the retry below
    }
    if (signal.aborted) return;
    onStatus(false);
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    delay = Math.min(delay * 2, 15_000);
  }
}

let shared: Subscribe | null = null;

/**
 * Listen to /api/events, and stop when `signal` aborts. Every caller in every tab of the browser shares one stream (see shared-events.ts),
 * because a browser has only 6 connections to the server and a stream that stays open takes one for good.
 */
export const subscribe: Subscribe = (onMessage, onStatus, signal) => {
  shared ??= shareWithinTab(shareAcrossTabs(connectEvents, browserTabEnv()));
  shared(onMessage, onStatus, signal);
};

/**
 * POST and read the answer as it is written. The server replies with Server-Sent Events, and EventSource can neither POST nor send the token,
 * so this reads the body with fetch. A refusal (not signed in, busy, a bad message) comes back as an ordinary error before any event.
 * Aborting `signal` closes this view of the answer. Whether the work behind it goes on is up to the caller's server.
 */
export async function postStream(path: string, body: unknown, onMessage: (m: SseMessage) => void, signal: AbortSignal): Promise<void> {
  const res = await fetch(path, { method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, body: JSON.stringify(body), signal });
  if (!res.ok || !res.body) return parse<never>(res);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const m of parser.push(decoder.decode(value, { stream: true }))) onMessage(m);
  }
}

/**
 * GET and read a stream that is already running on the server, from its first event. Returns false when there is none (204): the work is
 * done or never started. Aborting `signal` only closes this view, and the work on the server goes on.
 */
export async function getStream(path: string, onMessage: (m: SseMessage) => void, signal: AbortSignal): Promise<boolean> {
  const res = await fetch(path, { headers: authHeaders(), signal });
  if (res.status === 204) return false;
  if (!res.ok || !res.body) return parse<never>(res).then(() => false);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const m of parser.push(decoder.decode(value, { stream: true }))) onMessage(m);
  }
  return true;
}
