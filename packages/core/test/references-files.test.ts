import { describe, expect, it } from "vitest";
import { MiB, allowedKinds, checkUpload, safeFileName, sniffFile } from "../src";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
const GIF = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(64)]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(64)]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const mp4 = (brand: string) => Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftyp"), Buffer.from(brand), Buffer.alloc(32)]);
const WEBM = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]), Buffer.from("B\u0082\u0084webm"), Buffer.alloc(64)]);

describe("sniffFile", () => {
  it("recognises each kept type by its content, and says what it is served as", () => {
    expect(sniffFile(PNG)).toMatchObject({ mime: "image/png", ext: "png", kind: "image" });
    expect(sniffFile(JPEG)).toMatchObject({ mime: "image/jpeg", ext: "jpg", kind: "image" });
    expect(sniffFile(GIF)).toMatchObject({ mime: "image/gif", ext: "gif" });
    expect(sniffFile(WEBP)).toMatchObject({ mime: "image/webp", ext: "webp" });
    expect(sniffFile(PDF)).toMatchObject({ mime: "application/pdf", ext: "pdf", kind: "pdf" });
    expect(sniffFile(mp4("isom"))).toMatchObject({ mime: "video/mp4", kind: "video" });
    expect(sniffFile(mp4("mp42"))).toMatchObject({ mime: "video/mp4" });
    expect(sniffFile(WEBM)).toMatchObject({ mime: "video/webm", ext: "webm" });
  });

  it("recognises nothing that can run in a browser, and nothing it only looks like", () => {
    const nope: [string, Buffer][] = [
      ["svg", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')],
      ["svg with a declaration", Buffer.from('<?xml version="1.0"?><svg></svg>')],
      ["html", Buffer.from("<!doctype html><script>alert(1)</script>")],
      ["javascript", Buffer.from("alert(1)")],
      ["zip", Buffer.from("PK\x03\x04rest")],
      ["an executable", Buffer.from("MZ\x90\x00\x03")],
      ["a HEIC photo, which uses the same box as video", mp4("heic")],
      ["a QuickTime movie", mp4("qt  ")],
      ["Matroska, which shares WebM's header", Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("matroska"), Buffer.alloc(64)])],
      ["a RIFF file that is not WebP", Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVE"), Buffer.alloc(32)])],
      ["a PDF header that is not at the start", Buffer.from("junk%PDF-1.4")],
      ["nothing", Buffer.alloc(0)],
      ["a short PNG header", PNG.subarray(0, 5)],
    ];
    for (const [what, data] of nope) expect(sniffFile(data), what).toBeNull();
  });
});

describe("safeFileName", () => {
  const png = sniffFile(PNG) as NonNullable<ReturnType<typeof sniffFile>>;
  it("keeps only the last part of a path and plain characters, and ends in the extension the content calls for", () => {
    const cases: [string, string][] = [
      ["photo.png", "photo.png"],
      ["../../etc/passwd.png", "passwd.png"],
      ["..\\..\\windows\\system32\\evil.png", "evil.png"],
      ["C:\\Users\\someone\\Hero Shot (1).PNG", "Hero-Shot-1.png"],
      ["  weird name (1).PNG ", "weird-name-1.png"],
      ["/abs/path/with/slashes/a.png", "a.png"],
      [".hidden.png", "hidden.png"],
      ["---dashes---.png", "dashes.png"],
      ["foo..bar.png", "foo.bar.png"],
      ["trailing...png", "trailing.png"],
      ["日本語.png", "file.png"],
      ["", "file.png"],
      ["...", "file.png"],
      ["evil.html", "evil.png"], // the content decides the extension, not the name
      ["evil.php.png", "evil.php.png"],
      ["name\u0000with\u001fcontrol.png", "namewithcontrol.png"],
      ["a".repeat(300) + ".png", `${"a".repeat(60)}.png`],
    ];
    for (const [input, expected] of cases) expect(safeFileName(input, png), JSON.stringify(input)).toBe(expected);
  });

  it("never produces a name with a separator or a leading dot", () => {
    for (const input of ["a/b", "a\\b", ".x", "..", "../..", "x/../../y", "con:aux", "a\nb"]) {
      const name = safeFileName(input, png);
      expect(name, input).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/);
    }
  });
});

describe("checkUpload", () => {
  it("accepts a real file and gives it a safe name", () => {
    expect(checkUpload("My Mockup.JPEG", JPEG)).toMatchObject({ fileName: "My-Mockup.jpg", type: { mime: "image/jpeg" } });
  });

  it("refuses an empty file, a type it does not keep, and says what it does keep", () => {
    expect(() => checkUpload("a.png", Buffer.alloc(0))).toThrowError(expect.objectContaining({ code: "reference-invalid", message: "The file is empty" }));
    expect(() => checkUpload("logo.svg", Buffer.from("<svg/>"))).toThrowError(expect.objectContaining({ code: "reference-invalid", message: expect.stringContaining("PNG, JPEG, GIF and WebP images, PDFs") }));
    // Called a picture, but it is a script.
    expect(() => checkUpload("cute.png", Buffer.from("<script>alert(1)</script>"))).toThrowError(expect.objectContaining({ code: "reference-invalid" }));
  });

  it("holds each type to its size", () => {
    const big = (head: Buffer, bytes: number) => Buffer.concat([head, Buffer.alloc(bytes - head.length)]);
    expect(() => checkUpload("a.png", big(PNG, 25 * MiB + 1))).toThrowError(expect.objectContaining({ message: "That image is larger than 25 MiB" }));
    expect(() => checkUpload("a.pdf", big(PDF, 25 * MiB + 1))).toThrowError(expect.objectContaining({ message: "That pdf is larger than 25 MiB" }));
    expect(() => checkUpload("a.mp4", big(mp4("isom"), 50 * MiB + 1))).toThrowError(expect.objectContaining({ message: "That video is larger than 50 MiB" }));
    expect(checkUpload("a.png", big(PNG, 25 * MiB)).fileName).toBe("a.png");
    expect(checkUpload("a.mp4", big(mp4("isom"), 40 * MiB)).type.kind).toBe("video");
  });

  it("lets a PDF be kept as a deck, and nothing else be kept as something it is not", () => {
    expect(allowedKinds(sniffFile(PDF) as never)).toEqual(["pdf", "deck", "other"]);
    expect(allowedKinds(sniffFile(PNG) as never)).toEqual(["image", "other"]);
    expect(allowedKinds(sniffFile(WEBM) as never)).toEqual(["video", "other"]);
  });
});
