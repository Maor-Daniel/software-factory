import { SseParser, type SseMessage } from "./sse";

const TOKEN_KEY = "factory.token";

/**
 * `factory serve` prints a URL like http://127.0.0.1:4400/#token=... . Fragments are never sent to the
 * server, so the token stays out of server logs and Referer headers. Move it to sessionStorage and
 * remove it from the address bar.
 */
export function captureToken(): string | null {
  const match = /(?:^|[#&])token=([^&]+)/.exec(window.location.hash);
  if (match?.[1]) {
    sessionStorage.setItem(TOKEN_KEY, decodeURIComponent(match[1]));
    history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  return sessionStorage.getItem(TOKEN_KEY);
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
  const token = sessionStorage.getItem(TOKEN_KEY);
  return token ? { Authorization: `Bearer ${token}` } : {};
}

async function parse<T>(res: Response): Promise<T> {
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

export async function send<T>(method: "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  return parse<T>(
    await fetch(path, {
      method,
      headers: { ...authHeaders(), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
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
 * Subscribe to /api/events. EventSource cannot send an Authorization header, so this reads the stream
 * with fetch(). Reconnects with a short backoff until `signal` aborts.
 */
export function subscribe(
  onMessage: (m: SseMessage) => void,
  onStatus: (connected: boolean) => void,
  signal: AbortSignal,
): void {
  void (async () => {
    let delay = 1000;
    while (!signal.aborted) {
      try {
        const res = await fetch("/api/events", { headers: authHeaders(), signal });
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
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 15_000);
    }
  })();
}
