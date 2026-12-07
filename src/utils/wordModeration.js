const { createClient } = require("@supabase/supabase-js");

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

// Customize your unwanted / unsafe words list here
const UNWANTED_WORDS = [
  // Harassment / Abuse / Profanity
  "abuse",
  "idiot",
  "stupid",
  "loser",
  "shut up",
  "harass",
  "bully",
  "hate you",
  "scam",
  "fraud",
  // Privacy / Off-platform solicitation
  "send nudes",
  "whatsapp me",
  "telegram",
  "instagram",
  "phone number",
  "bank details",
  "otp",
  // Severe / Self-harm crisis keywords (high severity)
  "kill yourself",
  "kys",
  "die",
  "suicide",
  "self harm",
];

const HIGH_SEVERITY_WORDS = new Set([
  "kill yourself",
  "kys",
  "suicide",
  "self harm",
  "send nudes",
]);

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function detectUnwantedWords(text = "") {
  const clean = String(text || "").trim();
  if (!clean) return { flagged: false, matchedWords: [], severity: "warning" };

  const matched = [];
  for (const word of UNWANTED_WORDS) {
    const pattern = new RegExp(`\\b${escapeRegex(word)}\\b`, "i");
    if (pattern.test(clean)) {
      matched.push(word);
    }
  }

  if (matched.length === 0) {
    return { flagged: false, matchedWords: [], severity: "warning" };
  }

  const isHigh = matched.some((w) => HIGH_SEVERITY_WORDS.has(w.toLowerCase()));
  return {
    flagged: true,
    matchedWords: matched,
    severity: isHigh ? "high" : "warning",
  };
}

async function checkAndLogModeration({
  channel, // "peer" | "mentor" | "blackbox"
  roomId = null,
  senderId = null,
  senderRole = "USER",
  targetUserId = null,
  content = "",
}) {
  const result = detectUnwantedWords(content);
  if (!result.flagged) return result;

  const { data: flagRecord } = await supabaseAdmin
    .from("moderation_flags")
    .insert({
      channel,
      room_id: roomId ? String(roomId) : null,
      sender_id: senderId || null,
      sender_role: senderRole || null,
      target_user_id: targetUserId || null,
      content: String(content).slice(0, 1000),
      matched_words: result.matchedWords,
      severity: result.severity,
    })
    .select()
    .single();

  return {
    ...result,
    flagRecord,
  };
}

module.exports = {
  UNWANTED_WORDS,
  detectUnwantedWords,
  checkAndLogModeration,
};