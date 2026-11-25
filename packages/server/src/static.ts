import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { MiddlewareHandler } from "hono";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/**
 * Serve the built web UI from `root`. GET/HEAD only, never leaves `root`, and unknown paths fall back to
 * index.html so client-side routes work. /api/* is always left to the API routes.
 */
export function serveWeb(root: string): MiddlewareHandler {
  const base = path.resolve(root);
  return async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return next();
    const url = new URL(c.req.url);
    if (url.pathname.startsWith("/api/")) return next();

    let rel: string;
    try {
      rel = decodeURIComponent(url.pathname);
    } catch {
      return c.text("bad request", 400);
    }
    const wanted = path.resolve(base, `.${rel === "/" ? "/index.html" : rel}`);
    if (path.relative(base, wanted).startsWith("..")) return c.text("not found", 404);

    for (const candidate of [wanted, path.join(base, "index.html")]) {
      try {
        if (!(await stat(candidate)).isFile()) continue;
        const body = await readFile(candidate);
        return c.body(body, 200, {
          "content-type": TYPES[path.extname(candidate)] ?? "application/octet-stream",
          // The UI reads the API token from the URL fragment, so keep it out of any Referer.
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        });
      } catch {
        // try the fallback
      }
    }
    return c.text("not found", 404);
  };
}
