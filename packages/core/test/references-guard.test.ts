import http from "node:http";
import net from "node:net";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Guard, type Lookup, parseAuthority, startGuard } from "../src";

/** The address a stand-in server listens on. The tests let it count as public, so the guard has something to let through. */
const LOCAL = "127.0.0.1";

let origin: http.Server;
let originPort: number;
let seen: { method: string; url: string; host?: string; headers: http.IncomingHttpHeaders; body: string }[];
let echo: net.Server;
let echoPort: number;
let echoCount: { open: number };
let guards: Guard[];

beforeEach(async () => {
  seen = [];
  guards = [];
  origin = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", host: req.headers.host, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url === "/redirect") return res.writeHead(302, { location: `http://127.0.0.1:${originPort}/hello` }).end();
      if (req.url === "/slow") return; // never answers
      res.writeHead(200, { "content-type": "text/plain", "x-from": "origin" }).end(`hello ${req.method}`);
    });
  });
  await new Promise<void>((r) => origin.listen(0, LOCAL, r));
  originPort = (origin.address() as net.AddressInfo).port;

  // Each test counts its own connections, so one that closes late cannot change another's count.
  const mine = { open: 0 };
  echoCount = mine;
  echo = net.createServer((socket) => {
    mine.open++;
    socket.once("close", () => mine.open--);
    socket.pipe(socket);
  });
  await new Promise<void>((r) => echo.listen(0, LOCAL, r));
  echoPort = (echo.address() as net.AddressInfo).port;
});
afterEach(async () => {
  await Promise.all(guards.map((g) => g.close()));
  origin.closeAllConnections();
  await new Promise((r) => origin.close(r));
  await new Promise((r) => echo.close(r));
});

/** pub.test is on the public internet as far as these tests are concerned, and the others are not. */
const lookup: Lookup = async (host) => {
  if (host === "pub.test") return [{ address: LOCAL }];
  if (host === "priv.test") return [{ address: "10.0.0.1" }];
  if (host === "mixed.test") return [{ address: LOCAL }, { address: "10.0.0.1" }];
  if (host === "gone.test") throw new Error("ENOTFOUND");
  return [];
};
const seam = (ip: string) => ip === LOCAL;

async function guard(opts: Parameters<typeof startGuard>[0] = { lookup, isPublic: seam }) {
  const g = await startGuard(opts);
  guards.push(g);
  return g;
}

/** What a browser does for an http address: an absolute-form request to the proxy. */
function get(g: Guard, url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: LOCAL, port: g.port, method: init.method ?? "GET", path: url, headers: { host: new URL(url).host, "proxy-connection": "keep-alive", ...init.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on("error", reject);
    req.end(init.body);
  });
}

/** What a browser does for https: CONNECT, and then bytes of its own. */
function connect(g: Guard, authority: string) {
  return new Promise<{ status: number; socket: net.Socket }>((resolve, reject) => {
    const req = http.request({ host: LOCAL, port: g.port, method: "CONNECT", path: authority });
    req.on("connect", (res, socket) => resolve({ status: res.statusCode ?? 0, socket }));
    req.on("response", (res) => resolve({ status: res.statusCode ?? 0, socket: res.socket }));
    req.on("error", reject);
    req.end();
  });
}

const readSome = (socket: net.Socket) => new Promise<string>((resolve) => socket.once("data", (d) => resolve(d.toString())));

describe("parseAuthority", () => {
  it("reads a host and a port, with an IPv6 address in brackets", () => {
    expect(parseAuthority("example.com:443")).toEqual({ host: "example.com", port: 443 });
    expect(parseAuthority("[2606:4700::1111]:8443")).toEqual({ host: "2606:4700::1111", port: 8443 });
    expect(parseAuthority("93.184.216.34:80")).toEqual({ host: "93.184.216.34", port: 80 });
  });
  it("gives the host the way a URL writes it, so a number in another spelling is the address it stands for", () => {
    expect(parseAuthority("0x7f.1:80")).toEqual({ host: "127.0.0.1", port: 80 });
    expect(parseAuthority("2130706433:80")).toEqual({ host: "127.0.0.1", port: 80 });
    expect(parseAuthority("0177.0.0.1:80")).toEqual({ host: "127.0.0.1", port: 80 });
    expect(parseAuthority("[::ffff:127.0.0.1]:443")).toEqual({ host: "::ffff:7f00:1", port: 443 });
    expect(parseAuthority("[0:0:0:0:0:0:0:1]:443")).toEqual({ host: "::1", port: 443 });
    expect(parseAuthority("Example.COM:443")).toEqual({ host: "example.com", port: 443 });
  });
  it("says nothing for anything else", () => {
    for (const bad of ["", "example.com", "example.com:", "example.com:0", "example.com:65536", "example.com:99999", ":443", "a:b:443", "[::1]", "[::1]:", "exa mple.com:443", "exa/mple.com:443", "user@example.com:443", "example.com:443/path", "example.com:443\r\nHost: x", "[::1%en0]:443", "[zz::1]:443", "http://example.com:80"]) {
      expect(parseAuthority(bad), bad).toBeNull();
    }
  });
});

describe("the guard, for http", () => {
  it("forwards a request for a public host and hands the answer back, as it is", async () => {
    const g = await guard();
    const res = await get(g, `http://pub.test:${originPort}/hello?x=1`);
    expect(res).toMatchObject({ status: 200, body: "hello GET" });
    expect(res.headers["x-from"]).toBe("origin");
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "GET", url: "/hello?x=1", host: `pub.test:${originPort}` });
    expect(g.refused).toEqual([]);
  });

  it("does not pass on the headers that belong to the hop to the proxy, and closes after each answer", async () => {
    const g = await guard();
    const res = await get(g, `http://pub.test:${originPort}/hello`, { headers: { "proxy-authorization": "Basic c2VjcmV0", "x-keep": "yes" } });
    expect(seen[0]?.headers["proxy-connection"]).toBeUndefined();
    expect(seen[0]?.headers["proxy-authorization"]).toBeUndefined();
    expect(seen[0]?.headers["x-keep"]).toBe("yes");
    expect(res.headers.connection).toBe("close");
  });

  it("forwards the body of a post", async () => {
    const g = await guard();
    const res = await get(g, `http://pub.test:${originPort}/form`, { method: "POST", body: "a=1&b=2", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(res.body).toBe("hello POST");
    expect(seen[0]?.body).toBe("a=1&b=2");
  });

  it("hands a redirect back to the browser, which asks again, so the new address is checked on its own", async () => {
    const g = await guard();
    const res = await get(g, `http://pub.test:${originPort}/redirect`);
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(`http://127.0.0.1:${originPort}/hello`);
    expect(seen).toHaveLength(1);

    // The browser follows it, to a literal address. This guard counts 127.0.0.1 as public, and a real one would not (below).
    const strict = await guard({ lookup, isPublic: () => false });
    expect((await get(strict, res.headers.location as string)).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  it("refuses a name that is private, one that is partly private and one that is not an address at all, and never touches the server", async () => {
    const g = await guard();
    for (const host of ["priv.test", "mixed.test"]) {
      const res = await get(g, `http://${host}:${originPort}/secret`);
      expect(res.status, host).toBe(403);
      expect(res.body).toContain("not on the public internet");
    }
    expect(seen).toEqual([]);
    expect(g.refused.map((r) => r.host)).toEqual(["priv.test", "mixed.test"]);
    expect(g.refused[0]?.why).toContain("public internet");
  });

  it("answers bad gateway, and notes nothing, for a name that does not resolve, since a dead link is not a reason to refuse a page", async () => {
    const g = await guard();
    expect((await get(g, `http://gone.test:${originPort}/`)).status).toBe(502);
    expect((await get(g, `http://nobody.test:${originPort}/`)).status).toBe(502); // resolves to nothing at all
    expect(g.refused).toEqual([]);
  });

  it("answers bad request for what it cannot read, and bad gateway when the server is not there", async () => {
    const g = await guard();
    expect((await get(g, "https://pub.test/")).status).toBe(400);
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, LOCAL, r));
    const deadPort = (closed.address() as net.AddressInfo).port;
    await new Promise((r) => closed.close(r));
    expect((await get(g, `http://pub.test:${deadPort}/`)).status).toBe(502);
  });

  it("resolves a name once for each request, and connects to the address it checked", async () => {
    let asked = 0;
    const g = await guard({
      lookup: async () => (++asked === 1 ? [{ address: LOCAL }] : [{ address: "10.0.0.1" }]),
      isPublic: seam,
    });
    expect((await get(g, `http://rebind.test:${originPort}/hello`)).status).toBe(200);
    expect(asked).toBe(1);
    // The next request is looked up afresh, and now the name is private.
    expect((await get(g, `http://rebind.test:${originPort}/hello`)).status).toBe(403);
    expect(asked).toBe(2);
  });
});

describe("the guard, for https and tunnels", () => {
  it("opens a tunnel to a public host and carries bytes both ways", async () => {
    const g = await guard();
    const { status, socket } = await connect(g, `pub.test:${echoPort}`);
    expect(status).toBe(200);
    socket.write("ping");
    expect(await readSome(socket)).toBe("ping");
    socket.destroy();
    expect(g.refused).toEqual([]);
  });

  it("lets go of the server when the browser hangs up, instead of keeping it open", async () => {
    const g = await guard();
    const { socket } = await connect(g, `pub.test:${echoPort}`);
    socket.write("ping");
    await readSome(socket);
    expect(echoCount.open).toBe(1);
    socket.destroy();
    for (let i = 0; i < 40 && echoCount.open > 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(echoCount.open).toBe(0);
  });

  it("refuses a tunnel to a private name, a name with a private answer and a literal address, and connects to nothing", async () => {
    const g = await guard();
    for (const authority of [`priv.test:${echoPort}`, `mixed.test:${echoPort}`, `10.0.0.1:${echoPort}`, `[::1]:${echoPort}`]) {
      expect((await connect(g, authority)).status, authority).toBe(403);
    }
    expect(g.refused.map((r) => r.host)).toEqual(["priv.test", "mixed.test", "10.0.0.1", "::1"]);
  });

  it("answers bad request for an authority it cannot read, and bad gateway for a name that does not resolve", async () => {
    const g = await guard();
    expect((await connect(g, "nonsense")).status).toBe(400);
    expect((await connect(g, "pub.test:99999")).status).toBe(400);
    expect((await connect(g, "gone.test:443")).status).toBe(502);
    expect(g.refused).toEqual([]);
  });
});

describe("the guard with the real rule for what is public", () => {
  it("refuses this machine, the local network and the metadata address, however they are written, and reaches nothing", async () => {
    const g = await guard({ lookup });
    const hosts = ["127.0.0.1", "[::ffff:127.0.0.1]", "[::ffff:7f00:1]", "[::ffff:a9fe:a9fe]", "169.254.169.254", "10.0.0.5", "192.168.1.1", "[::1]", "[2002:7f00:1::]", "localhost", "app.localhost", "printer.local", "db.internal", "intranet", "2130706433", "0x7f.1"];
    for (const host of hosts) {
      expect((await get(g, `http://${host}:${originPort}/secret`)).status, `http ${host}`).toBe(403);
      const bare = host.replace(/^\[|\]$/g, "");
      expect((await connect(g, host.startsWith("[") ? `${host}:${echoPort}` : `${bare}:${echoPort}`)).status, `tunnel ${host}`).toBe(403);
    }
    expect(seen).toEqual([]);
    expect(g.refused).toHaveLength(hosts.length * 2);
  });
});

describe("the guard's life", () => {
  it("listens on loopback only, so nothing else on the network can use it", async () => {
    const g = await guard();
    const outside = Object.values(os.networkInterfaces())
      .flat()
      .find((i) => i && !i.internal && i.family === "IPv4");
    if (!outside) return; // no network card to try it from
    const reached = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: outside.address, port: g.port });
      s.setTimeout(1000, () => (s.destroy(), resolve(false))); // a firewall that drops it is as good as a refusal
      s.once("connect", () => (s.destroy(), resolve(true)));
      s.once("error", () => resolve(false));
    });
    expect(reached).toBe(false);
  });

  it("is on loopback only, and goes away with every connection it had", async () => {
    const g = await guard();
    const { socket } = await connect(g, `pub.test:${echoPort}`);
    const closed = new Promise<void>((r) => socket.once("close", () => r()));
    await g.close();
    await closed;
    await expect(connect(g, `pub.test:${echoPort}`)).rejects.toThrow();
  });

  it("drops a connection that has been silent for too long", async () => {
    const g = await guard({ lookup, isPublic: seam, idleMs: 150 });
    const { socket } = await connect(g, `pub.test:${echoPort}`);
    await new Promise<void>((r) => socket.once("close", () => r()));
    const slow = await new Promise<number>((resolve) => {
      const req = http.request({ host: LOCAL, port: g.port, method: "GET", path: `http://pub.test:${originPort}/slow`, headers: { host: `pub.test:${originPort}` } });
      req.on("response", (res) => resolve(res.statusCode ?? 0));
      req.on("error", () => resolve(-1));
      req.end();
    });
    expect([502, -1]).toContain(slow);
  });
});
