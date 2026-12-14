import { describe, expect, it } from "vitest";
import { checkMediaSet, detectMedia } from "../src/media/mediaFile";

describe("detectMedia", () => {
  it("recognises formats LinkedIn accepts by their bytes", () => {
    expect(detectMedia(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.mimeType).toBe("image/jpeg");
    expect(detectMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.mimeType).toBe("image/png");
    expect(detectMedia(Buffer.from("GIF89a..."))?.mimeType).toBe("image/gif");
    expect(detectMedia(Buffer.from("\0\0\0\x18ftypmp42....", "latin1"))).toEqual({ mediaType: "video", mimeType: "video/mp4" });
  });

  it("rejects anything else, whatever its name says", () => {
    expect(detectMedia(Buffer.from("%PDF-1.7"))).toBeNull();
    expect(detectMedia(Buffer.from("<svg></svg>"))).toBeNull();
    expect(detectMedia(Buffer.alloc(0))).toBeNull();
  });
});

describe("checkMediaSet", () => {
  const MB = 1024 * 1024;
  const img = (size = MB) => ({ mediaType: "image" as const, size });
  const vid = (size = MB) => ({ mediaType: "video" as const, size });

  it("allows no files, one video, or up to 20 photos", () => {
    expect(checkMediaSet([])).toBeNull();
    expect(checkMediaSet([vid()])).toBeNull();
    expect(checkMediaSet(Array.from({ length: 20 }, () => img(1000)))).toBeNull();
  });

  it("rejects mixing a video with photos, or two videos", () => {
    expect(checkMediaSet([img(), vid()])).toContain("not both");
    expect(checkMediaSet([vid(), vid()])).toContain("not both");
  });

  it("rejects more than 20 photos", () => {
    expect(checkMediaSet(Array.from({ length: 21 }, () => img(1000)))).toContain("at most 20");
  });

  it("rejects a photo over 8 MB and a set over 50 MB in total", () => {
    expect(checkMediaSet([img(9 * MB)])).toContain("too large");
    expect(checkMediaSet(Array.from({ length: 7 }, () => img(8 * MB)))).toContain("50 MB");
  });
});
