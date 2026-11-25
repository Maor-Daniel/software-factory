import { describe, expect, it } from "vitest";
import { type Lookup, NotPublicError, ipv6Bytes, isPrivateAddress, normalizeUrl, resolvePublicTarget } from "../src";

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

describe("ipv6Bytes", () => {
  const hex = (b: Uint8Array | null) => (b ? Buffer.from(b).toString("hex") : null);

  it("reads every way an address can be written into the same 16 bytes", () => {
    const loopback = "00000000000000000000000000000001";
    for (const text of ["::1", "0:0:0:0:0:0:0:1", "0000:0000:0000:0000:0000:0000:0000:0001", "0::1", "::0:1"]) expect(hex(ipv6Bytes(text)), text).toBe(loopback);
    expect(hex(ipv6Bytes("::"))).toBe("0".repeat(32));
    expect(hex(ipv6Bytes("2606:4700:4700::1111"))).toBe("260647004700000000000000" + "00001111");
    expect(hex(ipv6Bytes("1:2:3:4:5:6:7:8"))).toBe("00010002000300040005000600070008");
    expect(hex(ipv6Bytes("1::8"))).toBe("00010000000000000000000000000008");
    expect(hex(ipv6Bytes("FE80::ABCD"))).toBe("fe80000000000000000000000000abcd");
  });

  it("reads an IPv4 address at the end as the two groups it stands for, the same as the hex spelling", () => {
    expect(hex(ipv6Bytes("::ffff:127.0.0.1"))).toBe(hex(ipv6Bytes("::ffff:7f00:1")));
    expect(hex(ipv6Bytes("::ffff:169.254.169.254"))).toBe(hex(ipv6Bytes("::ffff:a9fe:a9fe")));
    expect(hex(ipv6Bytes("64:ff9b::10.0.0.1"))).toBe(hex(ipv6Bytes("64:ff9b::a00:1")));
    expect(hex(ipv6Bytes("1:2:3:4:5:6:1.2.3.4"))).toBe("00010002000300040005000601020304");
    expect(hex(ipv6Bytes("::1.2.3.4"))).toBe("00000000000000000000000001020304");
  });

  it("agrees with how a browser's own URL parser writes the address, for every address it can be given", () => {
    for (const text of ["::ffff:127.0.0.1", "::ffff:7f00:1", "2002:7f00:1::", "fe80::1", "64:ff9b::1.2.3.4", "2001:db8:0:0:0:0:0:1", "::", "1::", "0:0:0:0:0:ffff:1.2.3.4"]) {
      const canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
      expect(hex(ipv6Bytes(text)), `${text} written as ${canonical}`).toBe(hex(ipv6Bytes(canonical)));
    }
  });

  it("drops a zone, and says nothing for text that is not an address", () => {
    expect(hex(ipv6Bytes("fe80::1%en0"))).toBe(hex(ipv6Bytes("fe80::1")));
    for (const bad of ["", "1.2.3.4", "localhost", "1:2:3:4:5:6:7:8:9", "1::2::3", ":::", "12345::", "g::1", "1:2:3:4:5:6:7", "::1.2.3", "::256.1.1.1"]) expect(ipv6Bytes(bad), bad).toBeNull();
  });
});

describe("isPrivateAddress for IPv6", () => {
  it("sees an IPv4 address inside an IPv6 one however it is written, so ::ffff:7f00:1 is the loopback it stands for", () => {
    for (const ip of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:7f00:0001", "0:0:0:0:0:ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "::ffff:a00:1", "::ffff:192.168.1.1", "::ffff:c0a8:101", "::ffff:0.0.0.0", "::ffff:0:0"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["::ffff:8.8.8.8", "::ffff:808:808", "::ffff:5db8:d822"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("keeps every other form that carries or reaches an IPv4 address out, not just the ones that were thought of", () => {
    for (const ip of [
      "2002:7f00:1::", // 6to4 of 127.0.0.1
      "2002:a9fe:a9fe::1", // 6to4 of the cloud metadata address
      "2002:0808:0808::1", // 6to4 of a public address is still 6to4
      "64:ff9b::7f00:1", // NAT64 of 127.0.0.1
      "64:ff9b::10.0.0.1",
      "64:ff9b:1::1", // local-use NAT64
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "::7f00:1", // the old IPv4-compatible form
      "::10.0.0.1",
      "::5efe:7f00:1",
    ]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("keeps out everything that is not global unicast, and the special blocks inside it", () => {
    for (const ip of ["::", "::1", "fe80::1", "fe80::1%en0", "febf::1", "fec0::1", "fc00::1", "fdff::1", "ff02::1", "ff00::", "100::1", "4000::1", "5f00::1", "8000::1", "e000::1", "1fff::1", "2001:db8::1", "2001:0db8:ffff::1", "2001:1::1", "2001:10::1", "2001:1ff::1", "2002::", "3fff::1", "3fff:fff::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
  });

  it("lets real public addresses through, including the ones just outside the special blocks", () => {
    for (const ip of ["2606:4700:4700::1111", "2a00:1450:4001:81b::200e", "2001:4860:4860::8888", "2001:200::1", "2001:200:0:ff::1", "2a03:2880:f12f:83:face:b00c:0:25de", "2620:fe::fe", "3ffe::1", "3fff:1000::1", "2000::1", "3000::1", "2001:db9::1", "2003::1"]) {
      expect(isPrivateAddress(ip), ip).toBe(false);
    }
  });

  it("treats text that is not an address as private", () => {
    for (const ip of ["", "1:2:3:4:5:6:7:8:9", "::ffff:", "localhost"]) expect(isPrivateAddress(ip), ip).toBe(true);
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
    for (const addresses of [["127.0.0.1"], ["10.1.2.3"], ["192.168.0.5"], ["169.254.169.254"], ["93.184.216.34", "10.0.0.1"], ["::1"], ["::ffff:10.0.0.1"], ["::ffff:7f00:1"], ["2002:7f00:1::"]]) {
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
    for (const url of [
      "http://127.0.0.1:4400/",
      "http://10.0.0.1/",
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[fe80::1]/",
      "http://0.0.0.0/",
      // The URL parser rewrites these to the hex form, which is what the check has to understand.
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:7f00:1]:4400/",
      "http://[::ffff:169.254.169.254]/latest/meta-data/",
      "http://[::ffff:a9fe:a9fe]/",
      "http://[::ffff:192.168.1.10]/",
      "http://[2002:7f00:1::]/",
      "http://[64:ff9b::7f00:1]/",
      // Other ways of writing an IPv4 address that the URL parser turns into the plain one.
      "http://2130706433/",
      "http://0x7f.1/",
      "http://0177.0.0.1/",
      "http://127.1/",
    ]) {
      await expect(resolvePublicTarget(url, answers("93.184.216.34")), url).rejects.toMatchObject({ code: "reference-invalid" });
    }
    expect(await resolvePublicTarget("https://93.184.216.34/", answers())).toMatchObject({ address: "93.184.216.34", literal: true });
    expect(await resolvePublicTarget("https://[2606:4700:4700::1111]/", answers())).toMatchObject({ literal: true });
  });

  it("says so when a name cannot be looked up, or has no address, and does not call that private", async () => {
    const failing: Lookup = async () => {
      throw new Error("ENOTFOUND");
    };
    for (const lookup of [failing, answers()]) {
      const err = await resolvePublicTarget("https://no-such-host.example.com/", lookup).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: "reference-invalid", message: expect.stringContaining("could not be looked up") });
      expect(err).not.toBeInstanceOf(NotPublicError);
    }
    // A private answer is told apart from that, because a page that reaches for one is not the same as a page with a dead link.
    expect(await resolvePublicTarget("https://rebind.example.com/", answers("10.0.0.1")).catch((e: unknown) => e)).toBeInstanceOf(NotPublicError);
  });
});
