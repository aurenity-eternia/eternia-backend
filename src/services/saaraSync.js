const crypto = require("crypto");
const { supabaseAdmin } = require("../config/supabase");

const SAARA_API_BASE = (process.env.SAARA_API_BASE_URL || "http://127.0.0.1:8000/api/v1").replace(/\/+$/, "");
const SAARA_BRIDGE_SECRET = process.env.SAARA_BRIDGE_SECRET || "eternia-local-saara-bridge-secret-32chars";

function deriveSaaraIdentity(profile) {
  const cleanId = String(profile.id).replace(/-/g, "");
  const email = `saara_${cleanId}@eternia.internal`;
  const displayName = profile.username || profile.public_id || "Eternia User";
  const password = crypto
    .createHmac("sha256", SAARA_BRIDGE_SECRET)
    .update(String(profile.id))
    .digest("hex");

  return { email, displayName, password };
}

async function syncSaaraUserAndGetToken(profile) {
  const { email, displayName, password } = deriveSaaraIdentity(profile);

  // 1. Authenticate or auto-register in Saara FastAPI
  let authRes = await fetch(`${SAARA_API_BASE}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });

  if (authRes.status === 401 || authRes.status === 404) {
    authRes = await fetch(`${SAARA_API_BASE}/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email,
        display_name: displayName,
        password,
      }),
    });
  }

  if (!authRes.ok) {
    const errText = await authRes.text();
    throw new Error(`Saara auth sync failed (${authRes.status}): ${errText}`);
  }

  const authData = await authRes.json();

  // 2. Link public.users to public.profiles.id & save latest login timestamp
  const { data: saaraUser } = await supabaseAdmin
    .from("users")
    .update({
      eternia_profile_id: profile.id,
      display_name: displayName,
      is_active: profile.is_active !== false,
      last_login_at: new Date().toISOString(),
    })
    .eq("email", email)
    .select("id")
    .maybeSingle();

  // 3. Sync Eternia profile bio & companion defaults into Supabase
  if (saaraUser?.id) {
    await supabaseAdmin.from("user_profiles").upsert(
      {
        user_id: saaraUser.id,
        bio: profile.bio || null,
        timezone: "Asia/Kolkata",
      },
      { onConflict: "user_id" }
    );

    await supabaseAdmin.from("companions").upsert(
      {
        user_id: saaraUser.id,
        name: "Saara",
      },
      { onConflict: "user_id" }
    );
  }

  return authData.access_token;
}

module.exports = { syncSaaraUserAndGetToken };