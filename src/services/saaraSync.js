const { supabaseAdmin } = require("../config/supabase");
const { authenticateSaaraProfile } = require("./saaraAuth");

async function syncSaaraUserAndGetToken(profile) {
  const { email, displayName, authData } =
    await authenticateSaaraProfile(profile);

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