// Encrypts OAuth tokens (Google, Strava) before they are stored in the database.
// Key: TOKEN_ENCRYPTION_KEY, 32 random bytes base64-encoded (openssl rand -base64 32).
const crypto = require("node:crypto");

const VERSION = "v1";

function loadKey(base64Key = process.env.TOKEN_ENCRYPTION_KEY) {
  if (typeof base64Key !== "string" || base64Key.trim() === "") {
    throw new Error("TOKEN_ENCRYPTION_KEY is not set. Generate one with: openssl rand -base64 32");
  }
  const key = Buffer.from(base64Key.trim(), "base64");
  if (key.length !== 32) {
    throw new Error("TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes (openssl rand -base64 32).");
  }
  return key;
}

function createTokenCrypto(base64Key) {
  const key = loadKey(base64Key);

  function encrypt(plaintext) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [VERSION, iv, tag, ciphertext].map((part) =>
      typeof part === "string" ? part : part.toString("base64url")
    ).join(":");
  }

  function decrypt(stored) {
    const [version, iv, tag, ciphertext] = String(stored).split(":");
    if (version !== VERSION || !iv || !tag || ciphertext === undefined) {
      throw new Error("Unrecognized encrypted token format.");
    }
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final()
    ]).toString("utf8");
  }

  return { encrypt, decrypt };
}

module.exports = { createTokenCrypto, loadKey };
