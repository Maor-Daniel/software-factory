import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { decodeText, scanForPublishing } from "../src";
import { cleanupTempDirs, tempDir } from "./helpers";

cleanupTempDirs();

const SECRET_LINE = "API_KEY=abcdefghijklmnop\n";

describe("decodeText", () => {
  it("reads UTF-8, and UTF-16 with a byte order mark whatever the text, because Hebrew has hardly any zero bytes to give it away", () => {
    expect(decodeText(Buffer.from("plain שלום text\n", "utf8"))).toBe("plain שלום text\n");
    const hebrew = "שלום עולם שלום עולם\n";
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(hebrew, "utf16le")]);
    expect(le.subarray(0, 8192).filter((b) => b === 0).length * 3).toBeLessThan(le.length);
    expect(decodeText(le)).toBe(hebrew);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(hebrew, "utf16le").swap16()]);
    expect(decodeText(be)).toBe(hebrew);
  });

  it("reads UTF-16 text without a byte order mark when it is ASCII, either way round", () => {
    expect(decodeText(Buffer.from(SECRET_LINE, "utf16le"))).toBe(SECRET_LINE);
    expect(decodeText(Buffer.from(SECRET_LINE, "utf16le").swap16())).toBe(SECRET_LINE);
  });

  it("says a file with zero bytes that are not UTF-16 is binary", () => {
    expect(decodeText(Buffer.from([0, 1, 2, 3, 0, 4, 5]))).toBeNull();
    expect(decodeText(Buffer.concat([Buffer.from("MZ"), Buffer.alloc(100), Buffer.from([1, 2, 3])]))).toBeNull();
    // Zero bytes at odd and even places alike are not UTF-16 text.
    expect(decodeText(Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 65, 66]))).toBeNull();
  });

  it("copes with an odd number of bytes and with nothing at all", () => {
    expect(decodeText(Buffer.from([0xff, 0xfe, 0x41]))).toBe("");
    expect(decodeText(Buffer.from([0xfe, 0xff, 0x00]))).toBe("");
    expect(decodeText(Buffer.alloc(0))).toBe("");
  });
});

describe("scanForPublishing", () => {
  it("finds a secret in a text file, and says it looked", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "a.env"), `one\n${SECRET_LINE}`);
    expect(await scanForPublishing(path.join(dir, "a.env"), 1000)).toEqual({ findings: [{ rule: "env-secret-assignment", line: 2 }], looked: true });
  });

  it("does not read a file over the limit it is given, and says it did not", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "big.env"), SECRET_LINE);
    expect(await scanForPublishing(path.join(dir, "big.env"), SECRET_LINE.length - 1)).toEqual({ findings: [], looked: false });
    expect((await scanForPublishing(path.join(dir, "big.env"), SECRET_LINE.length)).looked).toBe(true);
  });

  it("does not look into a binary file, and says it did not", async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, "x.bin"), Buffer.concat([Buffer.from([0, 1, 0, 2]), Buffer.from(SECRET_LINE)]));
    expect(await scanForPublishing(path.join(dir, "x.bin"), 1000)).toEqual({ findings: [], looked: false });
  });

  it("does not look into a folder", async () => {
    const dir = await tempDir();
    expect(await scanForPublishing(dir, 1000)).toEqual({ findings: [], looked: false });
  });
});
