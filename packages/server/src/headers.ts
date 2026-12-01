import type { Context, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

/**
 * What the UI may do. Scripts and styles come only from the factory's own files, pictures may also be blobs (screenshots are fetched with
 * the token and shown from memory), and nothing can frame the page, submit a form elsewhere or send data to another site.
 */
export const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  // Only a presentation preview is framed: a deck page of ours, reached with a short-lived ticket, inside a sandbox with no origin.
  "frame-src 'self' blob:",
].join("; ");

/**
 * Headers every response gets, unless the route set its own (a reference file carries a stricter policy and keeps it).
 * The API is never cached, because what it says is private, and a page of the UI cannot be framed or sniffed.
 */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    const wanted: [string, string][] = [
      ["X-Content-Type-Options", "nosniff"],
      ["X-Frame-Options", "DENY"],
      ["Referrer-Policy", "no-referrer"],
      ["Cross-Origin-Resource-Policy", "same-origin"],
      ["Cross-Origin-Opener-Policy", "same-origin"],
      ["Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()"],
    ];
    const isApi = c.req.path.startsWith("/api/");
    if (isApi) wanted.push(["Cache-Control", "no-store"]);
    else if ((c.res.headers.get("content-type") ?? "").startsWith("text/html")) wanted.push(["Content-Security-Policy", UI_CSP]);

    const missing = wanted.filter(([name]) => !c.res.headers.has(name));
    if (missing.length === 0) return;
    try {
      for (const [name, value] of missing) c.res.headers.set(name, value);
    } catch {
      // A response whose headers cannot be changed is copied, and the copy gets them.
      c.res = new Response(c.res.body, c.res);
      for (const [name, value] of missing) c.res.headers.set(name, value);
    }
  };
}

export const MAX_JSON_BYTES = 2 * 1024 * 1024;

const tooLarge = (c: Context) => c.json({ error: "That request is too large", code: "request-too-large" }, 413);

/** A request body over 2 MiB is refused before it is read. The upload routes set their own, larger limit. */
export function jsonBodyLimit(isUpload: (method: string, path: string) => boolean): MiddlewareHandler {
  const limit = bodyLimit({ maxSize: MAX_JSON_BYTES, onError: tooLarge });
  return (c, next) => (isUpload(c.req.method, c.req.path) ? next() : limit(c, next));
}
