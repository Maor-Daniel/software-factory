import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { FactoryError } from "../errors";

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map(Number);
  return parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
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
    const lower = ip.toLowerCase();
    const mapped = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateAddress(mapped[1] as string);
    return lower === "::" || lower === "::1" || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower) || lower.startsWith("ff") || lower.startsWith("64:ff9b:") || lower.startsWith("2001:db8");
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
 * Before a browser is sent to an address, check that it is on the public internet, so a pasted address cannot make the factory open
 * this machine's own services or the local network. Every address the host resolves to must be public.
 */
export async function resolvePublicTarget(input: string, lookup: Lookup = defaultLookup): Promise<PublicTarget> {
  const u = normalizeUrl(input);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const blocked = new FactoryError("reference-invalid", "A screenshot is only taken of pages on the public internet, not of this machine or the local network. Upload a screenshot instead");

  if (isIP(host)) {
    if (isPrivateAddress(host)) throw blocked;
    return { href: u.href, host, address: host, literal: true };
  }
  const lower = host.toLowerCase();
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".lan") || !lower.includes(".")) throw blocked;

  let addresses: { address: string }[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new FactoryError("reference-invalid", `The name ${host} could not be looked up`);
  }
  if (addresses.length === 0 || addresses.some((a) => isPrivateAddress(a.address))) throw blocked;
  return { href: u.href, host, address: (addresses.find((a) => isIP(a.address) === 4) ?? addresses[0])?.address as string, literal: false };
}
