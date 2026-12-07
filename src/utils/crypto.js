const crypto = require("crypto");

function hashToken(raw) {
  return crypto.createHash("sha256").update(raw.trim()).digest("hex");
}

function hashAnswer(answer) {
  const normalized = answer.trim().toLowerCase();
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(normalized, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyAnswerHash(answer, storedHash) {
  const normalized = answer.trim().toLowerCase();
  const [salt, key] = storedHash.split(":");
  if (!salt || !key) return false;
  const hashBuffer = crypto.scryptSync(normalized, salt, 64);
  const keyBuffer = Buffer.from(key, "hex");
  if (hashBuffer.length !== keyBuffer.length) return false;
  return crypto.timingSafeEqual(hashBuffer, keyBuffer);
}

function generateCode(prefix = "REF", bytes = 4) {
  return `${prefix}-${crypto.randomBytes(bytes).toString("hex").toUpperCase()}`;
}

module.exports = {
  hashToken,
  hashAnswer,
  verifyAnswerHash,
  generateCode,
};