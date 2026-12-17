const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { createTokenCrypto } = require("../core/token-crypto");

const key = () => crypto.randomBytes(32).toString("base64");

test("encrypts and decrypts a token", () => {
  const tokens = createTokenCrypto(key());
  const stored = tokens.encrypt("ya29.secret-access-token");
  assert.notEqual(stored, "ya29.secret-access-token");
  assert.ok(!stored.includes("secret"));
  assert.equal(tokens.decrypt(stored), "ya29.secret-access-token");
});

test("each encryption uses a fresh IV", () => {
  const tokens = createTokenCrypto(key());
  assert.notEqual(tokens.encrypt("same"), tokens.encrypt("same"));
});

test("tampered ciphertext or the wrong key is rejected", () => {
  const tokens = createTokenCrypto(key());
  const stored = tokens.encrypt("refresh-token");
  const parts = stored.split(":");
  parts[3] = Buffer.from("different").toString("base64url");
  assert.throws(() => tokens.decrypt(parts.join(":")));
  assert.throws(() => createTokenCrypto(key()).decrypt(stored));
});

test("missing or wrong-length keys are refused with a helpful message", () => {
  assert.throws(() => createTokenCrypto(""), /openssl rand -base64 32/);
  assert.throws(() => createTokenCrypto(crypto.randomBytes(16).toString("base64")), /32 bytes/);
});
