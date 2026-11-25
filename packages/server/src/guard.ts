import type { MiddlewareHandler } from "hono";
import { tokensEqual } from "./auth";

/**
 * Defence against a malicious web page talking to a localhost server (CSRF and DNS rebinding):
 *  - the Host header must be one of our own loopback names with our port, which defeats rebinding;
 *  - a browser-supplied Origin must be one of those same origins. Requests without an Origin
 *    (curl, the CLI) are fine because they still need the bearer token below;
 *  - no CORS headers are ever sent, so other origins cannot read responses either.
 * `allowedHosts` is read on every request because the port is only known after listening.
 */
export function hostOriginGuard(allowedHosts: () => string[]): MiddlewareHandler {
  return async (c, next) => {
    const hosts = allowedHosts().map((h) => h.toLowerCase());
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (!hosts.includes(host)) return c.json({ error: "forbidden host" }, 403);

    const origin = c.req.header("origin");
    if (origin !== undefined && !hosts.some((h) => origin.toLowerCase() === `http://${h}`)) {
      return c.json({ error: "forbidden origin" }, 403);
    }
    await next();
  };
}

export function bearerAuth(token: string): MiddlewareHandler {
  return async (c, next) => {
    const match = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "");
    if (!match || !tokensEqual(match[1] as string, token)) {
      return c.json({ error: "unauthorized" }, 401);
    }
    await next();
  };
}
