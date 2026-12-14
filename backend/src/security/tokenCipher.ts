import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";

/**
 * Encrypts LinkedIn access tokens before they are written to the database.
 * AES-256-GCM: a stolen database dump is useless without the key, and any
 * tampering with the stored value makes decryption fail.
 */
export class TokenCipher {
  private readonly key: Buffer;

  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, "base64");
    if (this.key.length !== 32) {
      throw new Error("Token encryption key must be 32 bytes");
    }
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGORITHM, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const b64 = (b: Buffer) => b.toString("base64");
    return `${VERSION}:${b64(iv)}:${b64(tag)}:${b64(ciphertext)}`;
  }

  decrypt(stored: string): string {
    const [version, iv, tag, ciphertext] = stored.split(":");
    if (version !== VERSION || !iv || !tag || !ciphertext) {
      throw new Error("Unrecognised encrypted token format");
    }
    const decipher = createDecipheriv(ALGORITHM, this.key, Buffer.from(iv, "base64"));
    decipher.setAuthTag(Buffer.from(tag, "base64"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
  }
}
