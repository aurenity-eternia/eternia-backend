const crypto = require("crypto");

function deriveSaaraIdentity(profile) {
  if (!profile?.id) {
    throw new Error("Eternia profile ID is required for Saara authentication.");
  }

  const bridgeSecret = process.env.SAARA_BRIDGE_SECRET;
  if (!bridgeSecret) {
    throw new Error("SAARA_BRIDGE_SECRET is not configured.");
  }

  const profileId = String(profile.id);
  const email = `saara_${profileId.replace(/-/g, "")}@eternia.internal`;
  const displayName = profile.username || profile.public_id || "Eternia User";
  const signature = crypto
    .createHmac("sha256", bridgeSecret)
    .update(profileId)
    .digest("hex");

  return { profileId, email, displayName, signature };
}

async function postJson(path, body) {
  const saaraApiBase = (
    process.env.SAARA_API_BASE_URL || "https://mizu-z65c.onrender.com/api/v1"
  ).replace(/\/+$/, "");

  return fetch(`${saaraApiBase}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function authenticateSaaraProfile(profile) {
  const identity = deriveSaaraIdentity(profile);
  const credentials = {
    email: identity.email,
    password: identity.signature,
  };

  let authRes = await postJson("/auth/login", credentials);

  if (authRes.status === 401 || authRes.status === 404) {
    authRes = await postJson("/auth/register", {
      ...credentials,
      display_name: identity.displayName,
    });

    if (authRes.status === 409) {
      authRes = await postJson("/auth/bridge/sync", {
        profile_id: identity.profileId,
        signature: identity.signature,
      });
    }
  }

  if (!authRes.ok) {
    const detail = await authRes.text();
    throw new Error(
      `Saara Python auth failed (${authRes.status}): ${detail}`,
    );
  }

  const authData = await authRes.json();
  if (!authData.access_token) {
    throw new Error(
      "Saara authentication response did not include an access token.",
    );
  }

  return {
    email: identity.email,
    displayName: identity.displayName,
    authData,
  };
}

module.exports = {
  authenticateSaaraProfile,
  deriveSaaraIdentity,
};
