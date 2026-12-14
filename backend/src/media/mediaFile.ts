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
