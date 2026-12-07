const crypto = require("crypto");
const { supabaseAdmin, createAuthClient } = require("../config/supabase");
const { hashToken } = require("../utils/crypto");
const {
  usernameSchema,
  passwordSchema,
  signupSchema,
  loginSchema,
  recoverySetupSchema,
  recoveryResetSchema,
} = require("../utils/validation");
const {
  toInternalEmail,
  toLegacyInternalEmail,
  createAuthAccount,
  saveRecoveryQuestions,
  resetPasswordWithRecovery,
} = require("../services/account");
const { recordDailyStreak } = require("../services/streakService");
const { syncSaaraUserAndGetToken } = require("../services/saaraSync");

async function verifySpocCredential(type, rawValue) {
  if (!rawValue || !rawValue.trim()) {
    throw new Error(type === "QR" ? "QR token is required." : "SPOC code is required.");
  }

  const table = type === "QR" ? "qr_tokens" : "spoc_codes";
  const hashCol = type === "QR" ? "token_hash" : "code_hash";
  const hashed = hashToken(rawValue);

  const { data: record, error } = await supabaseAdmin
    .from(table)
    .select("id, spoc_id, expires_at, max_uses, uses, is_active, spocs(id, name, institution, is_active)")
    .eq(hashCol, hashed)
    .maybeSingle();

  if (error || !record || !record.is_active || !record.spocs || !record.spocs.is_active) {
    throw new Error(type === "QR" ? "Invalid or inactive QR code." : "Invalid or inactive SPOC code.");
  }

  if (record.expires_at && new Date(record.expires_at) < new Date()) {
    throw new Error("This SPOC credential has expired.");
  }

  if (record.max_uses !== null && record.uses >= record.max_uses) {
    throw new Error("This SPOC credential has reached its maximum usage limit.");
  }

  return {
    credentialId: record.id,
    table,
    currentUses: record.uses,
    spoc: record.spocs,
  };
}

async function applyReferralCodeToProfile(rawCode, profileId) {
  const cleanCode = (rawCode || "").trim().toUpperCase();
  if (!cleanCode) return null;

  const { data: referral, error } = await supabaseAdmin
    .from("referral_codes")
    .select("*")
    .eq("code", cleanCode)
    .maybeSingle();

  if (error || !referral) {
    throw new Error("Invalid referral code.");
  }

  if (referral.is_used) {
    throw new Error("This referral code has already been used.");
  }

  const { data: freshProfile, error: profErr } = await supabaseAdmin
    .from("profiles")
    .select("credits_balance")
    .eq("id", profileId)
    .single();

  if (profErr || !freshProfile) {
    throw new Error("Could not load user wallet balance.");
  }

  const currentBalance = Number(freshProfile.credits_balance ?? 0);
  const bonusCredits = Math.max(0, Number(referral.credit_amount ?? 0));
  const updatedBalance = currentBalance + bonusCredits;

  const { error: refUpdateErr } = await supabaseAdmin
    .from("referral_codes")
    .update({
      is_used: true,
      used_by: profileId,
      used_at: new Date().toISOString(),
    })
    .eq("id", referral.id);

  if (refUpdateErr) throw new Error(refUpdateErr.message);

  if (bonusCredits > 0) {
    const { error: balUpdateErr } = await supabaseAdmin
      .from("profiles")
      .update({ credits_balance: updatedBalance })
      .eq("id", profileId);

    if (balUpdateErr) throw new Error(balUpdateErr.message);

    await supabaseAdmin.from("credit_transactions").insert({
      profile_id: profileId,
      amount: bonusCredits,
      tx_type: "GRANTED",
      reason: `Referral code bonus (${referral.code})`,
    });

    await supabaseAdmin.from("transactions").insert({
      user_id: profileId,
      amount: bonusCredits,
      type: "CREDIT",
      description: `Referral code bonus (${referral.code})`,
    });
  }

  return {
    code: referral.code,
    bonusCredits,
    credits_balance: updatedBalance,
  };
}

function verifyAnswerAgainstStoredHash(rawAnswer, storedHash) {
  if (!storedHash) return false;
  const normalized = String(rawAnswer || "").trim().toLowerCase();

  if (storedHash.includes(":")) {
    const [salt, keyHex] = storedHash.split(":");
    if (!salt || !keyHex) return false;

    const keyBuffer = Buffer.from(keyHex, "hex");

    const scryptDerived = crypto.scryptSync(normalized, salt, keyBuffer.length);
    if (
      scryptDerived.length === keyBuffer.length &&
      crypto.timingSafeEqual(scryptDerived, keyBuffer)
    ) {
      return true;
    }

    const pbkdf2Sha512 = crypto.pbkdf2Sync(normalized, salt, 100000, keyBuffer.length, "sha512");
    if (
      pbkdf2Sha512.length === keyBuffer.length &&
      crypto.timingSafeEqual(pbkdf2Sha512, keyBuffer)
    ) {
      return true;
    }

    const pbkdf2Sha256 = crypto.pbkdf2Sync(normalized, salt, 10000, keyBuffer.length, "sha256");
    if (
      pbkdf2Sha256.length === keyBuffer.length &&
      crypto.timingSafeEqual(pbkdf2Sha256, keyBuffer)
    ) {
      return true;
    }

    return false;
  }

  return hashToken(normalized) === storedHash;
}

async function checkUsername(req, res, next) {
  try {
    const parsed = usernameSchema.safeParse(req.params.username);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const { data } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", parsed.data.toLowerCase())
      .maybeSingle();

    res.json({ available: !data });
  } catch (err) {
    next(err);
  }
}

async function validateSpoc(req, res) {
  try {
    const result = await verifySpocCredential("CODE", req.body.code);
    res.json({ valid: true, spoc: result.spoc });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function validateQr(req, res) {
  try {
    const result = await verifySpocCredential("QR", req.body.token);
    res.json({ valid: true, spoc: result.spoc });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function register(req, res) {
  try {
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const { username, password, method, credential } = parsed.data;
    const referralCode = (req.body.referralCode || "").trim().toUpperCase();
    const cleanUsername = username.toLowerCase();

    const { data: existing } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", cleanUsername)
      .maybeSingle();

    if (existing) {
      return res.status(409).json({ message: "Username is already taken." });
    }

    if (referralCode) {
      const { data: refCheck } = await supabaseAdmin
        .from("referral_codes")
        .select("id, is_used")
        .eq("code", referralCode)
        .maybeSingle();

      if (!refCheck) {
        return res.status(400).json({ message: "Invalid referral code." });
      }
      if (refCheck.is_used) {
        return res.status(400).json({ message: "This referral code has already been used." });
      }
    }

    let spocInfo = null;
    if (method === "CODE" || method === "QR") {
      spocInfo = await verifySpocCredential(method, credential);
    }

    const user = await createAuthAccount({
      username: cleanUsername,
      password,
      role: "USER",
      registrationType: spocInfo ? "SPOC" : "INDIVIDUAL",
      spocId: spocInfo ? spocInfo.spoc.id : null,
      mustChangePassword: false,
    });

    if (spocInfo) {
      await supabaseAdmin
        .from(spocInfo.table)
        .update({ uses: spocInfo.currentUses + 1 })
        .eq("id", spocInfo.credentialId);
    }

    let referralBonus = 0;
    if (referralCode) {
      const applied = await applyReferralCodeToProfile(referralCode, user.id);
      if (applied) {
        referralBonus = applied.bonusCredits;
        user.credits_balance = applied.credits_balance;
      }
    }

    syncSaaraUserAndGetToken(user).catch((err) => {
      console.warn("Background Saara signup sync skipped:", err.message);
    });

    res.status(201).json({
      message:
        referralBonus > 0
          ? `Account created! +${referralBonus} ETN referral bonus added.`
          : "Account created successfully.",
      user,
      referralBonus,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function redeemReferralCode(req, res) {
  try {
    const { code } = req.body;
    if (!code || !code.trim()) {
      return res.status(400).json({ message: "Please enter a referral code." });
    }

    const applied = await applyReferralCodeToProfile(code, req.profile.id);

    res.json({
      message: `Referral code applied! +${applied.bonusCredits} ETN added to your wallet.`,
      bonusCredits: applied.bonusCredits,
      credits_balance: applied.credits_balance,
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function getRecoveryQuestionsList(req, res, next) {
  try {
    const { data, error } = await supabaseAdmin
      .from("recovery_questions")
      .select("id, question_text")
      .eq("is_active", true)
      .order("id", { ascending: true });

    if (error) throw new Error(error.message);
    res.json({ questions: data });
  } catch (err) {
    next(err);
  }
}

async function setupRecoveryQuestions(req, res) {
  try {
    const parsed = recoverySetupSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    await saveRecoveryQuestions(parsed.data.profileId, parsed.data.answers);
    res.status(201).json({ message: "Recovery questions saved successfully." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function login(req, res, next) {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const { username, password } = parsed.data;
    const authClient = createAuthClient();

    let authResult = await authClient.auth.signInWithPassword({
      email: toInternalEmail(username),
      password,
    });

    if (authResult.error || !authResult.data.session) {
      authResult = await authClient.auth.signInWithPassword({
        email: toLegacyInternalEmail(username),
        password,
      });
    }

    if (authResult.error || !authResult.data.session) {
      return res.status(401).json({ message: "Invalid username or password." });
    }

    const { data: profile, error: profileError } = await supabaseAdmin
      .from("profiles")
      .select(
        "id, public_id, username, role, registration_type, spoc_id, institute_id, bio, credits_balance, current_streak, longest_streak, last_streak_date, is_verified, is_active, must_change_password"
      )
      .eq("auth_user_id", authResult.data.user.id)
      .maybeSingle();

    if (profileError) {
      console.error("Profile fetch error:", profileError);
      return res.status(500).json({ message: "Database error loading profile." });
    }

    if (!profile) {
      return res.status(404).json({ message: "Profile record missing for this user." });
    }

    if (profile.is_active === false) {
      return res.status(403).json({ message: "Account is disabled." });
    }

    const streak = await recordDailyStreak(profile.id);

    syncSaaraUserAndGetToken(profile).catch((err) => {
      console.warn("Background Saara login sync skipped:", err.message);
    });

    res.json({
      token: authResult.data.session.access_token,
      refreshToken: authResult.data.session.refresh_token,
      user: {
        ...profile,
        current_streak: streak?.current_streak ?? profile.current_streak ?? 1,
        longest_streak: streak?.longest_streak ?? profile.longest_streak ?? 1,
        last_streak_date: streak?.last_streak_date ?? profile.last_streak_date,
      },
    });
  } catch (err) {
    next(err);
  }
}

async function me(req, res) {
  const streak = await recordDailyStreak(req.profile.id);
  const { auth_user_id, ...safeProfile } = req.profile;

  res.json({
    user: {
      ...safeProfile,
      current_streak: streak?.current_streak ?? safeProfile.current_streak ?? 0,
      longest_streak: streak?.longest_streak ?? safeProfile.longest_streak ?? 0,
      last_streak_date: streak?.last_streak_date ?? safeProfile.last_streak_date,
    },
  });
}

async function changePassword(req, res, next) {
  try {
    const parsed = passwordSchema.safeParse(req.body.newPassword);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const { error } = await supabaseAdmin.auth.admin.updateUserById(
      req.authUser.id,
      { password: parsed.data }
    );
    if (error) throw new Error(error.message);

    await supabaseAdmin
      .from("profiles")
      .update({ must_change_password: false, updated_at: new Date().toISOString() })
      .eq("id", req.profile.id);

    res.json({ message: "Password updated successfully." });
  } catch (err) {
    next(err);
  }
}

async function fetchUserRecoveryQuestions(req, res) {
  try {
    const parsed = usernameSchema.safeParse(req.body.username);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    const cleanUsername = parsed.data.toLowerCase();
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", cleanUsername)
      .maybeSingle();

    if (!profile) {
      return res.status(404).json({ message: "Username not found." });
    }

    const { data: answerRows, error: ansErr } = await supabaseAdmin
      .from("user_recovery_answers")
      .select("question_id")
      .eq("profile_id", profile.id)
      .order("question_id", { ascending: true });

    if (ansErr || !answerRows || answerRows.length < 3) {
      return res.status(400).json({ message: "Recovery questions are not set up for this account." });
    }

    const questionIds = answerRows.map((r) => Number(r.question_id));

    const { data: questionRows } = await supabaseAdmin
      .from("recovery_questions")
      .select("id, question_text")
      .in("id", questionIds);

    const textMap = new Map((questionRows || []).map((q) => [Number(q.id), q.question_text]));

    const questions = questionIds.map((qId) => ({
      id: qId,
      question_text: textMap.get(qId) || "",
    }));

    res.json({ questions });
  } catch (err) {
    res.status(404).json({ message: err.message });
  }
}

async function verifyUserRecoveryAnswers(req, res) {
  try {
    const parsedUser = usernameSchema.safeParse(req.body.username);
    if (!parsedUser.success) {
      return res.status(400).json({ message: parsedUser.error.issues[0].message });
    }

    const answers = req.body.answers;
    if (!Array.isArray(answers) || answers.length !== 3) {
      return res.status(400).json({ message: "Please answer all 3 security questions." });
    }

    const cleanUsername = parsedUser.data.toLowerCase();
    const { data: profile } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", cleanUsername)
      .maybeSingle();

    if (!profile) {
      return res.status(404).json({ message: "User not found." });
    }

    const { data: storedRows, error } = await supabaseAdmin
      .from("user_recovery_answers")
      .select("question_id, answer_hash")
      .eq("profile_id", profile.id);

    if (error || !storedRows || storedRows.length < 3) {
      return res.status(400).json({ message: "Recovery questions are not set up for this account." });
    }

    const hashMap = new Map(storedRows.map((r) => [Number(r.question_id), r.answer_hash]));

    const allCorrect = answers.every((item) => {
      const expectedHash = hashMap.get(Number(item.questionId));
      return verifyAnswerAgainstStoredHash(item.answer, expectedHash);
    });

    if (!allCorrect) {
      return res.status(401).json({
        message: "One or more security answers are incorrect. All 3 must match.",
      });
    }

    res.json({ verified: true, message: "All 3 security answers verified." });
  } catch (err) {
    res.status(400).json({ message: err.message || "Verification failed." });
  }
}

async function resetPassword(req, res) {
  try {
    const parsed = recoveryResetSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ message: parsed.error.issues[0].message });
    }

    await resetPasswordWithRecovery(parsed.data);
    res.json({ message: "Password has been reset successfully. Please sign in." });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function verifySpocCode(req, res) {
  try {
    const code = (req.params.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ message: "SPOC code is required." });

    const { data: spoc, error } = await supabaseAdmin
      .from("spocs")
      .select("id, name, spoc_code, is_active, institute:institute_id(id, name, city)")
      .eq("spoc_code", code)
      .eq("is_active", true)
      .maybeSingle();

    if (error || !spoc) {
      return res.status(404).json({ message: "Invalid or inactive SPOC Institute Code." });
    }

    res.json({
      spoc: {
        id: spoc.id,
        name: spoc.name,
        spoc_code: spoc.spoc_code,
        institute_id: spoc.institute?.id || null,
        institute_name: spoc.institute?.name || spoc.name,
      },
    });
  } catch (err) {
    res.status(400).json({ message: err.message });
  }
}

async function registerWithSpocCode(req, res) {
  try {
    const { spocCode, username, password } = req.body;
    const cleanCode = (spocCode || "").trim().toUpperCase();
    const cleanUsername = (username || "").trim().toLowerCase();

    if (!cleanCode || !cleanUsername || !password || password.length < 6) {
      return res.status(400).json({
        message: "SPOC code, username, and a password (min 6 chars) are required.",
      });
    }

    const { data: spoc } = await supabaseAdmin
      .from("spocs")
      .select("id, name, institute_id, is_active")
      .eq("spoc_code", cleanCode)
      .eq("is_active", true)
      .maybeSingle();

    if (!spoc) {
      return res.status(400).json({ message: "Invalid SPOC Institute Code." });
    }

    const { data: existingUser } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("username", cleanUsername)
      .maybeSingle();

    if (existingUser) {
      return res.status(409).json({ message: "Username already taken. Choose another." });
    }

    const profile = await createAuthAccount({
      username: cleanUsername,
      password,
      role: "USER",
      registrationType: "SPOC",
      spocId: spoc.id,
      mustChangePassword: false,
    });

    if (spoc.institute_id) {
      await supabaseAdmin
        .from("profiles")
        .update({ institute_id: spoc.institute_id })
        .eq("id", profile.id);
    }

    syncSaaraUserAndGetToken(profile).catch((err) => {
      console.warn("Background Saara SPOC signup sync skipped:", err.message);
    });

    res.status(201).json({
      message: "Account created! Redirecting to sign in...",
      user: {
        ...profile,
        institute_id: spoc.institute_id || null,
      },
      loginCredentials: { username: cleanUsername },
    });
  } catch (err) {
    res.status(400).json({ message: err.message || "Registration failed." });
  }
}

module.exports = {
  checkUsername,
  validateSpoc,
  validateQr,
  register,
  redeemReferralCode,
  getRecoveryQuestionsList,
  setupRecoveryQuestions,
  login,
  me,
  changePassword,
  fetchUserRecoveryQuestions,
  verifyUserRecoveryAnswers,
  resetPassword,
  verifySpocCode,
  registerWithSpocCode,
};