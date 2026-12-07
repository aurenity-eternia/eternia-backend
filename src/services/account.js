const { supabaseAdmin } = require("../config/supabase");
const { hashAnswer, verifyAnswerHash } = require("../utils/crypto");

const PREFIX = {
  USER: "USR",
  SPOC: "SPC",
  MENTOR: "MTR",
  ADMIN: "ADM",
  PEER_TO_PEER: "P2P",
  BLACKBOX_MENTOR: "BBM",
};

function toInternalEmail(username) {
  const normalized = username.trim().toLowerCase();
  const hex = Buffer.from(normalized, "utf8").toString("hex");
  return `u_${hex}@eternia.local`;
}

function toLegacyInternalEmail(username) {
  return `${username.trim().toLowerCase()}@eternia.local`;
}

async function createAuthAccount({
  password,
  username,
  role = "USER",
  registrationType = "INDIVIDUAL",
  spocId = null,
  mustChangePassword = false,
}) {
  const cleanUsername = username.trim().toLowerCase();
  const internalEmail = toInternalEmail(cleanUsername);

  const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
    email: internalEmail,
    password,
    email_confirm: true,
  });
  if (authError) throw new Error(authError.message);

  try {
    const { data: publicId, error: idError } = await supabaseAdmin.rpc("next_public_id", {
      p_prefix: PREFIX[role],
    });
    if (idError) throw new Error(idError.message);

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .insert({
        auth_user_id: authData.user.id,
        public_id: publicId,
        username: cleanUsername,
        role,
        registration_type: registrationType,
        spoc_id: spocId,
        is_verified: true,
        is_active: true,
        must_change_password: mustChangePassword,
      })
      .select(
        "id, public_id, username, role, registration_type, spoc_id, is_verified, is_active, must_change_password"
      )
      .single();

    if (profileError) throw new Error(profileError.message);
    return profile;
  } catch (err) {
    await supabaseAdmin.auth.admin.deleteUser(authData.user.id);
    throw err;
  }
}

async function saveRecoveryQuestions(profileId, answers) {
  const rows = answers.map((item) => ({
    profile_id: profileId,
    question_id: item.questionId,
    answer_hash: hashAnswer(item.answer),
  }));

  const { error } = await supabaseAdmin
    .from("user_recovery_answers")
    .insert(rows);

  if (error) throw new Error(error.message);
}

async function getUserRecoveryQuestions(username) {
  const cleanUsername = username.trim().toLowerCase();

  const { data: profile, error: profileErr } = await supabaseAdmin
    .from("profiles")
    .select("id, is_active")
    .eq("username", cleanUsername)
    .maybeSingle();

  if (profileErr || !profile || !profile.is_active) {
    throw new Error("Account not found or inactive.");
  }

  const { data: answers, error } = await supabaseAdmin
    .from("user_recovery_answers")
    .select("question_id, recovery_questions(id, question_text)")
    .eq("profile_id", profile.id);

  if (error || !answers || answers.length < 3) {
    throw new Error("Recovery questions are not set up for this account.");
  }

  return answers.map((row) => ({
    questionId: row.recovery_questions.id,
    questionText: row.recovery_questions.question_text,
  }));
}

async function resetPasswordWithRecovery({ username, answers, newPassword }) {
  const cleanUsername = username.trim().toLowerCase();

  const { data: profile, error: profileErr } = await supabaseAdmin
    .from("profiles")
    .select("id, auth_user_id, is_active")
    .eq("username", cleanUsername)
    .maybeSingle();

  if (profileErr || !profile || !profile.is_active) {
    throw new Error("Invalid username or recovery answers.");
  }

  const { data: storedRows, error: ansErr } = await supabaseAdmin
    .from("user_recovery_answers")
    .select("question_id, answer_hash")
    .eq("profile_id", profile.id);

  if (ansErr || !storedRows || storedRows.length !== 3) {
    throw new Error("Recovery verification failed.");
  }

  const allMatch = storedRows.every((stored) => {
    const submitted = answers.find((a) => Number(a.questionId) === stored.question_id);
    if (!submitted) return false;
    return verifyAnswerHash(submitted.answer, stored.answer_hash);
  });

  if (!allMatch) {
    throw new Error("One or more recovery answers are incorrect.");
  }

  const { error: updateErr } = await supabaseAdmin.auth.admin.updateUserById(
    profile.auth_user_id,
    { password: newPassword }
  );

  if (updateErr) throw new Error(updateErr.message);

  await supabaseAdmin
    .from("profiles")
    .update({ must_change_password: false, updated_at: new Date().toISOString() })
    .eq("id", profile.id);
}

module.exports = {
  toInternalEmail,
  toLegacyInternalEmail,
  createAuthAccount,
  saveRecoveryQuestions,
  getUserRecoveryQuestions,
  resetPasswordWithRecovery,
};