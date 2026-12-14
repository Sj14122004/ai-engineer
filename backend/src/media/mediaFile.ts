export type MediaType = "image" | "video";

export const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB
export const MAX_VIDEO_BYTES = 50 * 1024 * 1024; // 50 MB (keeps the free server's memory safe)

export interface DetectedMedia {
  mediaType: MediaType;
  mimeType: string;
}

/**
 * Identifies a file by its first bytes rather than trusting its name or the
 * browser's content type. Only formats LinkedIn accepts are allowed.
 */
export function detectMedia(data: Buffer): DetectedMedia | null {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
    return { mediaType: "image", mimeType: "image/jpeg" };
  }
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { mediaType: "image", mimeType: "image/png" };
  }
  if (data.length >= 6 && ["GIF87a", "GIF89a"].includes(data.subarray(0, 6).toString("latin1"))) {
    return { mediaType: "image", mimeType: "image/gif" };
  }
  // MP4 / MOV family: "ftyp" box at byte 4
  if (data.length >= 12 && data.subarray(4, 8).toString("latin1") === "ftyp") {
    return { mediaType: "video", mimeType: "video/mp4" };
  }
  return null;
}

export function maxBytesFor(type: MediaType): number {
  return type === "image" ? MAX_IMAGE_BYTES : MAX_VIDEO_BYTES;
}

export const MAX_PHOTOS = 20;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024; // all files of one post together

/**
 * LinkedIn allows either one video, or 1-20 photos, per post (no mixing).
 * Returns an error message, or null when the set is fine.
 */
export function checkMediaSet(items: { mediaType: MediaType; size: number }[]): string | null {
  if (items.length === 0) return null;
  const videos = items.filter((i) => i.mediaType === "video").length;
  if (videos > 0 && items.length > 1) {
    return "A post can have one video, or up to 20 photos, but not both.";
  }
  if (items.length > MAX_PHOTOS) return `A post can have at most ${MAX_PHOTOS} photos.`;
  for (const i of items) {
    if (i.size > maxBytesFor(i.mediaType)) {
      return "File is too large. Photos can be up to 8 MB and videos up to 50 MB.";
    }
  }
  const total = items.reduce((sum, i) => sum + i.size, 0);
  if (total > MAX_TOTAL_BYTES) return "All files together can be at most 50 MB.";
  return null;
}
