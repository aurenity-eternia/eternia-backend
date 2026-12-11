const crypto = require("crypto");

const STUN_SERVERS = [
  {
    urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"],
  },
];

function getIceServerConfig(profileId, env = process.env, now = Date.now()) {
  const turnUrls = (env.TURN_URLS || "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  const sharedSecret = env.TURN_SHARED_SECRET;

  if (turnUrls.length === 0 && !sharedSecret) {
    return { iceServers: STUN_SERVERS, turnConfigured: false };
  }

  if (turnUrls.length === 0 || !sharedSecret) {
    throw new Error("Configure both TURN_URLS and TURN_SHARED_SECRET.");
  }

  if (turnUrls.some((url) => !/^turns?:[^,\s]+$/i.test(url))) {
    throw new Error("TURN_URLS must contain comma-separated turn: or turns: URLs.");
  }

  const ttlSeconds = Number(env.TURN_CREDENTIAL_TTL_SECONDS || 3600);
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) {
    throw new Error("TURN_CREDENTIAL_TTL_SECONDS must be an integer from 60 to 86400.");
  }

  const expiresAt = Math.floor(now / 1000) + ttlSeconds;
  const username = `${expiresAt}:${profileId}`;
  const credential = crypto
    .createHmac("sha1", sharedSecret)
    .update(username)
    .digest("base64");

  return {
    iceServers: [
      ...STUN_SERVERS,
      { urls: turnUrls, username, credential },
    ],
    turnConfigured: true,
    expiresAt: new Date(expiresAt * 1000).toISOString(),
  };
}

module.exports = { getIceServerConfig };
