import type { Reference } from "@factory/core";
import { fetchBlob } from "./api";

export const KIND_OPTIONS: { id: Reference["kind"]; label: string }[] = [
  { id: "site", label: "Web page" },
  { id: "deck", label: "Deck" },
  { id: "image", label: "Image" },
  { id: "pdf", label: "PDF" },
  { id: "video", label: "Video" },
  { id: "other", label: "Other" },
];

export const KIND_LABEL: Record<Reference["kind"], string> = Object.fromEntries(KIND_OPTIONS.map((k) => [k.id, k.label])) as Record<Reference["kind"], string>;

/** What the file picker offers. The server decides again by looking at the content. */
export const ACCEPT = ".png,.jpg,.jpeg,.gif,.webp,.pdf,.mp4,.webm";
export const MAX_UPLOAD_MIB = 50;

/** A picture of an image reference is the image itself when it is small enough to show in a grid. */
const MAX_INLINE_IMAGE = 4 * 1024 * 1024;

export function parseTags(text: string): string[] {
  return [...new Set(text.split(",").map((t) => t.trim().toLowerCase().replace(/\s+/g, "-")).filter((t) => t !== ""))];
}

export function allTags(refs: Reference[]): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of refs) for (const t of r.tags) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export interface RefFilter {
  query: string;
  tag: string;
  kind: string;
}

export function filterRefs(refs: Reference[], f: RefFilter): Reference[] {
  const q = f.query.trim().toLowerCase();
  return refs.filter((r) => {
    if (f.kind !== "" && r.kind !== f.kind) return false;
    if (f.tag !== "" && !r.tags.includes(f.tag)) return false;
    if (q === "") return true;
    return [r.title, r.note, r.url ?? "", r.original_name ?? "", ...r.tags].some((x) => x.toLowerCase().includes(q));
  });
}

export const newestFirst = (refs: Reference[]): Reference[] => [...refs].sort((a, b) => (a.captured_at < b.captured_at ? 1 : a.captured_at > b.captured_at ? -1 : a.id < b.id ? 1 : -1));

/** Only an http or https address is ever turned into a link, whatever a record holds. */
export function safeHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

export function hostOf(url: string | undefined): string {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : "";
  } catch {
    return "";
  }
}

/** The API path of the picture to show for a reference, or null when there is none. */
export function pictureOf(ref: Reference, bust = 0): string | null {
  if (ref.thumb) return `/api/references/${encodeURIComponent(ref.id)}/thumb?v=${bust}`;
  if (ref.kind === "image" && ref.file && (ref.bytes ?? Number.POSITIVE_INFINITY) <= MAX_INLINE_IMAGE) return `/api/references/${encodeURIComponent(ref.id)}/file?v=${bust}`;
  return null;
}

const OPENABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "video/mp4", "video/webm"]);

/**
 * Open an uploaded file in a tab. It is fetched with the token and opened from a local blob, and only when the server says it is one of the
 * kept types. Anything else is offered as a download instead, so nothing the library holds is ever opened as a page.
 */
export async function openReferenceFile(ref: Reference): Promise<void> {
  const blob = await fetchBlob(`/api/references/${encodeURIComponent(ref.id)}/file`);
  const url = URL.createObjectURL(blob);
  if (OPENABLE.has(blob.type)) {
    window.open(url, "_blank", "noopener");
  } else {
    const a = document.createElement("a");
    a.href = url;
    a.download = ref.original_name ?? "reference";
    a.click();
  }
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
