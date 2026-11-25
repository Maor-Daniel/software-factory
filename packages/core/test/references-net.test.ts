import { describe, expect, it } from "vitest";
import { type Lookup, isPrivateAddress, normalizeUrl, resolvePublicTarget } from "../src";

const answers = (...addresses: string[]): Lookup => async () => addresses.map((address) => ({ address }));

describe("isPrivateAddress", () => {
  it("says which addresses are not on the public internet", () => {
    for (const ip of ["127.0.0.1", "127.1.2.3", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "192.0.0.1", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:10.0.0.1", "::ffff:127.0.0.1", "2001:db8::1", "not-an-ip"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("lets public addresses through, including the edges of the private ranges", () => {
    for (const ip of ["8.8.8.8", "93.184.216.34", "1.1.1.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1", "11.0.0.1", "169.253.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });
});

describe("normalizeUrl", () => {
  it("accepts an http or https address and returns it normalised", () => {
    expect(normalizeUrl("  https://Example.com/a b?x=1#frag ").href).toBe("https://example.com/a%20b?x=1#frag");
    expect(normalizeUrl("http://example.com").href).toBe("http://example.com/");
  });

  it("refuses everything else", () => {
    for (const bad of ["", "example.com", "javascript:alert(1)", "file:///etc/passwd", "ftp://example.com/x", "data:text/html,<script>", "https://user:pass@example.com/", "https://user@example.com/", `https://example.com/${"a".repeat(2100)}`, "https://"]) {
      expect(() => normalizeUrl(bad), bad.slice(0, 40)).toThrowError(expect.objectContaining({ code: "reference-invalid" }));
    }
  });
});

describe("resolvePublicTarget", () => {
  it("accepts a name that resolves only to public addresses, and returns the address to use", async () => {
    expect(await resolvePublicTarget("https://example.com/x", answers("93.184.216.34"))).toEqual({ href: "https://example.com/x", host: "example.com", address: "93.184.216.34", literal: false });
    expect((await resolvePublicTarget("https://example.com/", answers("2606:4700::1111", "93.184.216.34"))).address).toBe("93.184.216.34");
    expect((await resolvePublicTarget("https://example.com/", answers("2606:4700::1111"))).address).toBe("2606:4700::1111");
  });

  it("refuses a name that resolves to this machine or the local network, even when only one answer is private", async () => {
    for (const addresses of [["127.0.0.1"], ["10.1.2.3"], ["192.168.0.5"], ["169.254.169.254"], ["93.184.216.34", "10.0.0.1"], ["::1"], ["::ffff:10.0.0.1"], []]) {
      await expect(resolvePublicTarget("https://rebind.example.com/", answers(...addresses)), addresses.join()).rejects.toMatchObject({ code: "reference-invalid", message: expect.stringContaining("public internet") });
    }
  });

  it("refuses names that are only ever local, without looking them up", async () => {
    let looked = 0;
    const counting: Lookup = async () => {
      looked++;
      return [{ address: "93.184.216.34" }];
    };
    for (const host of ["localhost", "app.localhost", "printer.local", "db.internal", "nas.lan", "intranet", "LOCALHOST"]) {
      await expect(resolvePublicTarget(`http://${host}:3000/`, counting), host).rejects.toMatchObject({ code: "reference-invalid" });
    }
    expect(looked).toBe(0);
  });

  it("checks an address written as numbers directly", async () => {
    for (const url of ["http://127.0.0.1:4400/", "http://10.0.0.1/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/", "http://[fe80::1]/", "http://0.0.0.0/"]) {
      await expect(resolvePublicTarget(url, answers("93.184.216.34")), url).rejects.toMatchObject({ code: "reference-invalid" });
    }
    expect(await resolvePublicTarget("https://93.184.216.34/", answers())).toMatchObject({ address: "93.184.216.34", literal: true });
    expect(await resolvePublicTarget("https://[2606:4700:4700::1111]/", answers())).toMatchObject({ literal: true });
  });

  it("says so when a name cannot be looked up", async () => {
    const failing: Lookup = async () => {
      throw new Error("ENOTFOUND");
    };
    await expect(resolvePublicTarget("https://no-such-host.example.com/", failing)).rejects.toMatchObject({ code: "reference-invalid", message: expect.stringContaining("could not be looked up") });
  });
});
