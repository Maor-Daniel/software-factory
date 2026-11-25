import http from "node:http";
import net from "node:net";
import { type IsPublic, type Lookup, NotPublicError, resolvePublicHost } from "./net";

/**
 * A proxy that the screenshot browser has to go through, and that refuses every address that is not on the public internet.
 *
 * Checking the first address is not enough: a public page can answer with a redirect to this machine, or carry a picture or a frame that
 * points at it, and the browser would follow. So the browser gets no way to reach anything but this proxy, which looks at the host of every
 * request it makes, tunnels or forwards the ones that are public and refuses the rest. The address it connects to is one it has checked
 * itself a moment before, so a name that answers differently the second time cannot get past it either.
 *
 * Nothing is read or changed on the way through. A secure connection is a tunnel the proxy cannot see into.
 */
export interface GuardOptions {
  lookup?: Lookup;
  /** Whether an address counts as public. Only tests replace this. */
  isPublic?: IsPublic;
  /** How long a connection may sit with nothing moving before it is dropped. */
  idleMs?: number;
}

export interface Refusal {
  host: string;
  why: string;
}

export interface Guard {
  /** The port on 127.0.0.1 that the browser is pointed at. */
  port: number;
  /** Every request that was refused, in order. A page that reached for something private leaves one here. */
  refused: Refusal[];
  /** Stops listening and drops every open connection. */
  close(): Promise<void>;
}

const DEFAULT_IDLE_MS = 30_000;

/**
 * "example.com:443" or "[2606:4700::1111]:443" as a host and a port. Null for anything else.
 * The host comes back the way a URL would write it, so a number written as 0x7f.1 or 2130706433 is the address it stands for,
 * and one that is looked at as a name is not a way to get past a check made on the address.
 */
export function parseAuthority(text: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9A-Fa-f:.]+)\]|([A-Za-z0-9._-]+)):(\d{1,5})$/.exec(text);
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535) return null;
  try {
    const host = new URL(m[1] !== undefined ? `http://[${m[1]}]/` : `http://${m[2]}/`).hostname.replace(/^\[|\]$/g, "");
    return host === "" ? null : { host, port };
  } catch {
    return null;
  }
}

// Headers that belong to one hop and are not passed on.
const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authorization", "proxy-authenticate", "te", "trailer", "transfer-encoding", "upgrade"]);

function passedOn(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) if (!HOP_BY_HOP.has(name.toLowerCase())) out[name] = value;
  out.connection = "close";
  return out;
}

export async function startGuard(opts: GuardOptions = {}): Promise<Guard> {
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  const refused: Refusal[] = [];
  const open = new Set<net.Socket>();
  const track = <S extends net.Socket>(socket: S): S => {
    open.add(socket);
    socket.setTimeout(idleMs, () => socket.destroy());
    socket.once("close", () => open.delete(socket));
    return socket;
  };

  /**
   * The address to connect to, or the status to answer with. A host that is not public is refused and noted. A name that does not resolve is
   * only a bad gateway: nothing private was asked for, and a page with a dead link on it is still a page.
   */
  async function allow(host: string): Promise<{ address: string } | { status: 403 | 502 }> {
    try {
      return { address: (await resolvePublicHost(host, opts.lookup, opts.isPublic)).address };
    } catch (err) {
      if (!(err instanceof NotPublicError)) return { status: 502 };
      refused.push({ host, why: err.message });
      return { status: 403 };
    }
  }

  const server = http.createServer();
  server.on("connection", (socket) => track(socket));

  // Secure connections, and anything else a page asks to have tunnelled: CONNECT host:port.
  server.on("connect", (req, client: net.Socket, head: Buffer) => {
    client.on("error", () => client.destroy());
    const target = parseAuthority(req.url ?? "");
    if (!target) {
      client.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    void (async () => {
      const found = await allow(target.host);
      if ("status" in found) {
        client.end(found.status === 403 ? "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n" : "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        return;
      }
      const upstream = track(net.connect({ host: found.address, port: target.port }));
      upstream.once("connect", () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length > 0) upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on("error", () => {
        if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        client.destroy();
      });
      upstream.once("close", () => client.destroy());
      client.once("close", () => upstream.destroy());
    })();
  });

  // Plain http: the request line carries the whole address.
  server.on("request", (req, res) => {
    const end = (status: number, text: string) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" }).end(`${text}\n`);
    };
    let url: URL;
    try {
      url = new URL(req.url ?? "");
    } catch {
      return end(400, "Bad request");
    }
    if (url.protocol !== "http:") return end(400, "Bad request");

    void (async () => {
      const found = await allow(url.hostname.replace(/^\[|\]$/g, ""));
      if ("status" in found) return end(found.status, found.status === 403 ? "That address is not on the public internet" : "Bad gateway");
      const upstream = http.request(
        { host: found.address, port: Number(url.port || 80), method: req.method, path: `${url.pathname}${url.search}`, headers: passedOn(req.headers), agent: false, setHost: false },
        (answer) => {
          const headers = passedOn(answer.headers);
          res.writeHead(answer.statusCode ?? 502, answer.statusMessage, headers);
          answer.pipe(res);
        },
      );
      upstream.setTimeout(idleMs, () => upstream.destroy());
      upstream.on("error", () => (res.headersSent ? res.destroy() : end(502, "Bad gateway")));
      req.pipe(upstream);
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    refused,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of open) socket.destroy();
      }),
  };
}
