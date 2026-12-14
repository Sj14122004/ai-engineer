import { describe, expect, it } from "vitest";
import { detectMedia } from "../src/media/mediaFile";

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
