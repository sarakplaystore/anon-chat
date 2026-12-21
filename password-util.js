// Private room password hashing — scrypt (memory-hard KDF) with a random salt.
// The plaintext password is never stored; only salted hashes are kept on disk.
const crypto = require("crypto");

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };
// Legacy unsalted sha256 of the default password "321" — used only when no
// password file exists yet (fresh installs made without the installer).
const LEGACY_SHA256 = "8d23cf6c86e834a7aa6eded54c26ce2bb2e74903538c61bdd5d2197997ab2f72";

// Returns a storable hash record: { version, kdf, salt, hash, params }
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password == null ? "" : password), salt, 32, SCRYPT_PARAMS).toString("hex");
  return { version: 1, kdf: "scrypt", salt, hash, params: { ...SCRYPT_PARAMS } };
}

// stored: hash record from password.json, a legacy sha256 hex string, or null/undefined
// (null → fall back to the built-in default password hash).
function verifyPassword(password, stored) {
  const pw = String(password == null ? "" : password);
  try {
    if (stored == null) {
      return safeEqualHex(crypto.createHash("sha256").update(pw).digest("hex"), LEGACY_SHA256);
    }
    if (typeof stored === "string") {
      return safeEqualHex(crypto.createHash("sha256").update(pw).digest("hex"), stored);
    }
    if (stored.kdf === "scrypt" && stored.salt && stored.hash) {
      const p = stored.params || SCRYPT_PARAMS;
      const computed = crypto.scryptSync(pw, String(stored.salt), 32, {
        N: Number(p.N) || SCRYPT_PARAMS.N,
        r: Number(p.r) || SCRYPT_PARAMS.r,
        p: Number(p.p) || SCRYPT_PARAMS.p,
      });
      const expected = Buffer.from(String(stored.hash), "hex");
      return computed.length === expected.length && crypto.timingSafeEqual(computed, expected);
    }
    return false;
  } catch {
    return false;
  }
}

function safeEqualHex(aHex, bHex) {
  try {
    const a = Buffer.from(String(aHex), "hex");
    const b = Buffer.from(String(bHex), "hex");
    return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

module.exports = { hashPassword, verifyPassword, SCRYPT_PARAMS, LEGACY_SHA256 };
