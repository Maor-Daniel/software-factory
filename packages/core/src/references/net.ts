import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { FactoryError } from "../errors";

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

/**
 * The 16 bytes of an IPv6 address, in any of the ways it can be written: with "::" in it, with leading zeros left out, with an IPv4 address at the end,
 * and with a zone ("%en0") on the end. Null when it is not an IPv6 address.
 */
export function ipv6Bytes(text: string): Uint8Array | null {
  const zone = text.indexOf("%");
  const t = zone === -1 ? text : text.slice(0, zone);
  if (isIP(t) !== 6) return null;

  const groups = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    const pieces = part.split(":");
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i] as string;
      if (i === pieces.length - 1 && piece.includes(".")) {
        const v4 = ipv4Parts(piece);
        if (!v4) return null;
        out.push(((v4[0] as number) << 8) | (v4[1] as number), ((v4[2] as number) << 8) | (v4[3] as number));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
        out.push(Number.parseInt(piece, 16));
      }
    }
    return out;
  };

  const halves = t.split("::");
  if (halves.length > 2) return null;
  const head = groups(halves[0] as string);
  const tail = halves.length === 2 ? groups(halves[1] as string) : [];
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...tail];
  const bytes = new Uint8Array(16);
  all.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

/** An address that is not on the public internet: this machine, the local network, link-local, shared address space, multicast or reserved. */
export function isPrivateAddress(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const p = ipv4Parts(ip);
    if (!p) return true;
    const [a, b] = p as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 0) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    const b = ipv6Bytes(ip);
    if (!b) return true;
    // An IPv4 address written inside an IPv6 one is that IPv4 address, whichever way it is spelled: ::ffff:127.0.0.1 and ::ffff:7f00:1 are the same.
    if (b.subarray(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return isPrivateAddress(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
    // Only 2000::/3 is handed out to the public internet. Loopback, unspecified, unique local, link local, multicast, NAT64 and the old
    // IPv4-compatible form are all outside it, so a list of what is private does not have to be complete.
    if (((b[0] as number) & 0xe0) !== 0x20) return true;
    const first = ((b[0] as number) << 8) | (b[1] as number);
    const second = ((b[2] as number) << 8) | (b[3] as number);
    if (first === 0x2001 && second < 0x0200) return true; // 2001::/23: Teredo, benchmarking, ORCHID and other protocol assignments
    if (first === 0x2001 && second === 0x0db8) return true; // documentation
    if (first === 0x2002) return true; // 6to4, which carries an IPv4 address inside it
    if (first === 0x3fff && (second & 0xf000) === 0) return true; // 3fff::/20, documentation
    return false;
  }
  return true;
}

export type Lookup = (host: string) => Promise<{ address: string }[]>;

const defaultLookup: Lookup = (host) => dnsLookup(host, { all: true });

/** What a page may be fetched from: its normalised address, the host, and the public address that host resolved to. */
export interface PublicTarget {
  href: string;
  host: string;
  /** The address the host resolved to, which the browser is told to use for it so the answer cannot change in between. */
  address: string;
  literal: boolean;
}

export function normalizeUrl(input: string): URL {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    throw new FactoryError("reference-invalid", "That is not a web address");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new FactoryError("reference-invalid", "Only http and https addresses can be kept");
  if (u.username !== "" || u.password !== "") throw new FactoryError("reference-invalid", "An address with a user name or password in it cannot be kept");
  if (u.href.length > 2000) throw new FactoryError("reference-invalid", "That address is too long");
  return u;
}

/**
 * The host is on this machine or the local network. It is told apart from a name that simply does not resolve, because a page that
 * mentions a dead address is no reason to refuse it, and one that reaches for a private address is.
 */
export class NotPublicError extends FactoryError {
  constructor() {
    super("reference-invalid", "A screenshot is only taken of pages on the public internet, not of this machine or the local network. Upload a screenshot instead");
    this.name = "NotPublicError";
  }
}
const blocked = () => new NotPublicError();

/** A name that only ever means this machine or the local network, which needs no lookup to refuse. */
export function isLocalName(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".lan") || !lower.includes(".");
}

/** What counts as public. Only a test replaces this, to let a stand-in server on this machine play the part of one. */
export type IsPublic = (ip: string) => boolean;
const defaultIsPublic: IsPublic = (ip) => !isPrivateAddress(ip);

/**
 * The address to connect to for a host, when the host is on the public internet. A name must resolve only to public addresses, so one
 * answer that is private refuses it, and the address returned is one of those that was checked, so a second lookup cannot give another.
 */
export async function resolvePublicHost(host: string, lookup: Lookup = defaultLookup, isPublic: IsPublic = defaultIsPublic): Promise<{ address: string; literal: boolean }> {
  if (isIP(host)) {
    if (!isPublic(host)) throw blocked();
    return { address: host, literal: true };
  }
  if (isLocalName(host)) throw blocked();

  let addresses: { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    addresses = [];
  }
  // A name with no address is a name that is not there. It is not a private one, so it does not count as reaching for this machine.
  if (addresses.length === 0) throw new FactoryError("reference-invalid", `The name ${host} could not be looked up`);
  if (addresses.some((a) => !isPublic(a.address))) throw blocked();
  return { address: (addresses.find((a) => isIP(a.address) === 4) ?? addresses[0])?.address as string, literal: false };
}

/**
 * Before a browser is sent to an address, check that it is on the public internet, so a pasted address cannot make the factory open
 * this machine's own services or the local network. This is the early answer. The browser is then held to the same rule for every
 * request it makes after that (see guard.ts), because a page can send it to another address with a redirect or a picture.
 */
export async function resolvePublicTarget(input: string, lookup: Lookup = defaultLookup, isPublic: IsPublic = defaultIsPublic): Promise<PublicTarget> {
  const u = normalizeUrl(input);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const found = await resolvePublicHost(host, lookup, isPublic);
  return { href: u.href, host, address: found.address, literal: found.literal };
}
