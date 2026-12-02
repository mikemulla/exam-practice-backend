// Helpers for pictures in the question library.

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;

/** "Spinal Cord (H&E) 02.JPG" -> "spinal-cord-h-e-02" */
function normalizeImageName(value) {
  return String(value || "")
    .trim()
    .replace(/\.(jpe?g|png|webp)$/i, "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 80);
}

function isValidImageName(name) {
  return NAME_RE.test(String(name || ""));
}

/** Does the file really start like the picture type it claims to be? */
function hasImageSignature(file) {
  const b = file?.buffer;
  if (!b || b.length < 12 || !IMAGE_TYPES.has(file.mimetype)) return false;
  if (file.mimetype === "image/jpeg") return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (file.mimetype === "image/png") return b.subarray(0, 4).toString("hex") === "89504e47";
  return b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP";
}

module.exports = { IMAGE_TYPES, normalizeImageName, isValidImageName, hasImageSignature };
