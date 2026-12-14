import { describe, expect, it } from "vitest";
import { TokenCipher } from "../src/security/tokenCipher";
import { TEST_KEY } from "./helpers";

describe("TokenCipher", () => {
  const cipher = new TokenCipher(TEST_KEY);

  it("round-trips a token", () => {
    const stored = cipher.encrypt("AQX-secret-token");
    expect(stored).not.toContain("AQX-secret-token");
    expect(cipher.decrypt(stored)).toBe("AQX-secret-token");
  });

  it("uses a fresh IV each time", () => {
    expect(cipher.encrypt("same")).not.toBe(cipher.encrypt("same"));
  });

  it("rejects tampered data", () => {
    const [v, iv, tag, data] = cipher.encrypt("token").split(":");
    const flipped = Buffer.from(data, "base64");
    flipped[0] ^= 1;
    expect(() => cipher.decrypt([v, iv, tag, flipped.toString("base64")].join(":"))).toThrow();
  });

  it("rejects the wrong key", () => {
    const other = new TokenCipher(Buffer.alloc(32, 9).toString("base64"));
    expect(() => other.decrypt(cipher.encrypt("token"))).toThrow();
  });

  it("requires a 32-byte key", () => {
    expect(() => new TokenCipher(Buffer.alloc(16).toString("base64"))).toThrow();
  });
});
