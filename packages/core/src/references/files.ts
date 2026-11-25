import { FactoryError } from "../errors";

export const MiB = 1024 * 1024;

export type UploadKind = "image" | "pdf" | "video";

export interface FileType {
  /** What the content is, which is what the file is served as. */
  mime: string;
  /** The extension the file is stored under, whatever it was called. */
  ext: string;
  kind: UploadKind;
  maxBytes: number;
}

const T = {
  png: { mime: "image/png", ext: "png", kind: "image", maxBytes: 25 * MiB },
  jpeg: { mime: "image/jpeg", ext: "jpg", kind: "image", maxBytes: 25 * MiB },
  gif: { mime: "image/gif", ext: "gif", kind: "image", maxBytes: 25 * MiB },
  webp: { mime: "image/webp", ext: "webp", kind: "image", maxBytes: 25 * MiB },
  pdf: { mime: "application/pdf", ext: "pdf", kind: "pdf", maxBytes: 25 * MiB },
  mp4: { mime: "video/mp4", ext: "mp4", kind: "video", maxBytes: 50 * MiB },
  webm: { mime: "video/webm", ext: "webm", kind: "video", maxBytes: 50 * MiB },
} as const satisfies Record<string, FileType>;

/** The biggest upload there is, for a limit on the request itself. */
export const MAX_UPLOAD_BYTES = 50 * MiB;

export const FILE_TYPES: readonly FileType[] = Object.values(T);

const ascii = (buf: Buffer, from: number, to: number) => buf.subarray(from, to).toString("latin1");

// The brands a video's "ftyp" box can carry. HEIC photos use the same box, with other brands, and are not video.
const MP4_BRANDS = new Set(["isom", "iso2", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "dash", "M4V ", "M4VH", "f4v "]);

/**
 * What a file is, from its first bytes. The name and the type the browser sent are not used, because both are whatever the sender wrote.
 * Scriptable formats (SVG, HTML) are not recognised at all, so they cannot be uploaded.
 */
export function sniffFile(buf: Buffer): FileType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return T.png;
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return T.jpeg;
  if (buf.length >= 6 && (ascii(buf, 0, 6) === "GIF87a" || ascii(buf, 0, 6) === "GIF89a")) return T.gif;
  if (buf.length >= 12 && ascii(buf, 0, 4) === "RIFF" && ascii(buf, 8, 12) === "WEBP") return T.webp;
  if (buf.length >= 5 && ascii(buf, 0, 5) === "%PDF-") return T.pdf;
  if (buf.length >= 12 && ascii(buf, 4, 8) === "ftyp" && MP4_BRANDS.has(ascii(buf, 8, 12))) return T.mp4;
  // WebM and Matroska share a header. Only the one that says it is WebM is taken.
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3 && ascii(buf, 0, 64).includes("webm")) return T.webm;
  return null;
}

/**
 * A name that is safe to keep on disk: the last part of whatever path was sent, with only letters, digits, dots, dashes and underscores,
 * not starting with a dot, and always ending in the extension the content calls for.
 */
export function safeFileName(original: string, type: FileType): string {
  const last = (original.split(/[\\/]/).pop() ?? "").trim();
  const stem = last
    .replace(/\.[A-Za-z0-9]{1,8}$/, "")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/^[.-]+/, "")
    .replace(/[.-]+$/, "")
    .slice(0, 60);
  return `${stem === "" ? "file" : stem}.${type.ext}`;
}

/** The name an upload came with, kept for display only. */
export function displayName(original: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is being removed
  return (original.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
}

export interface CheckedUpload {
  type: FileType;
  fileName: string;
}

export function checkUpload(original: string, data: Buffer): CheckedUpload {
  if (data.length === 0) throw new FactoryError("reference-invalid", "The file is empty");
  const type = sniffFile(data);
  if (!type) {
    throw new FactoryError("reference-invalid", "That is not a file the library can keep. It takes PNG, JPEG, GIF and WebP images, PDFs, and MP4 and WebM videos");
  }
  if (data.length > type.maxBytes) {
    throw new FactoryError("reference-invalid", `That ${type.kind} is larger than ${type.maxBytes / MiB} MiB`);
  }
  return { type, fileName: safeFileName(original, type) };
}

/** What kinds a person may give a file, besides the one its content says. A PDF is often a deck. */
export function allowedKinds(type: FileType): string[] {
  return type.kind === "pdf" ? ["pdf", "deck", "other"] : [type.kind, "other"];
}
