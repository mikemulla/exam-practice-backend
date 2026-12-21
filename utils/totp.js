// Time-based one-time codes (RFC 6238), the 6-digit codes shown by Google Authenticator and similar apps.
// SHA-1, 30-second steps, 6 digits: the settings every authenticator app uses by default.
const crypto = require("crypto");

const STEP_SECONDS = 30;
const DIGITS = 6;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(text) {
  const clean = String(text || "").toUpperCase().replace(/[\s=-]/g, "");
  if (!clean || /[^A-Z2-7]/.test(clean)) return null;
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// A new random secret, as the base32 text an authenticator app takes.
const generateSecret = () => base32Encode(crypto.randomBytes(20));

function codeAt(key, step, digits = DIGITS) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac("sha1", key).update(counter).digest();
  const offset = mac[mac.length - 1] & 15;
  const num = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(num).padStart(digits, "0");
}

const stepAt = (ms) => Math.floor(ms / 1000 / STEP_SECONDS);

// The time step the code belongs to (now, or one step either side for clock drift), or null.
function verifyCode(secret, code, { now = Date.now(), window = 1 } = {}) {
  const key = base32Decode(secret);
  const typed = String(code || "").replace(/\s/g, "");
  if (!key || key.length < 10 || !/^\d{6}$/.test(typed)) return null;
  const current = stepAt(now);
  for (let d = -window; d <= window; d++) {
    const step = current + d;
    const expected = codeAt(key, step);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(typed))) return step;
  }
  return null;
}

const otpauthUrl = (secret, account = "admin", issuer = "Bambo") =>
  `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;

module.exports = { generateSecret, verifyCode, codeAt, stepAt, base32Encode, base32Decode, otpauthUrl };
