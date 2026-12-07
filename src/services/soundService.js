const { createClient } = require("@supabase/supabase-js");

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const TABLE_NAME = "wellbeing_sounds";
const COMPLETION_THRESHOLD = 0.70; // 70% completion triggers XP + ETN transfer

function createHttpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

/* =========================================================
   ADMIN SERVICE METHODS
   ========================================================= */

async function getAllAdminSounds() {
  const { data, error } = await supabaseAdmin
    .from(TABLE_NAME)
    .select("*")
    .order("created_at", { ascending: false });

  if (error) throw createHttpError(500, error.message);
  return data || [];
}

async function createAdminSound({ file, payload = {} }) {
  const {
    title,
    category = "Relaxation",
    is_paid = "false",
    price_eternian = 0,
    duration_seconds = 0,
    xp_reward = 25,
    etn_reward = 5,
  } = payload;

  if (!file) throw createHttpError(400, "Please select an audio file.");
  if (!title || !String(title).trim()) {
    throw createHttpError(400, "Track title is required.");
  }

  const ext = (file.originalname.split(".").pop() || "mp3").toLowerCase();
  const filePath = `tracks/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;

  const { error: uploadError } = await supabaseAdmin.storage
    .from("sounds")
    .upload(filePath, file.buffer, {
      contentType: file.mimetype,
      upsert: false,
    });

  if (uploadError) throw createHttpError(500, uploadError.message);

  const { data: publicUrlData } = supabaseAdmin.storage
    .from("sounds")
    .getPublicUrl(filePath);

  const paidBool = is_paid === true || is_paid === "true";

  const { data: inserted, error: dbError } = await supabaseAdmin
    .from(TABLE_NAME)
    .insert({
      title: String(title).trim(),
      category: String(category).trim() || "Relaxation",
      audio_url: publicUrlData.publicUrl,
      is_paid: paidBool,
      price_eternian: paidBool ? Math.max(0, Number(price_eternian) || 0) : 0,
      duration_seconds: Math.max(0, Number(duration_seconds) || 0),
      xp_reward: Math.max(0, Number(xp_reward) || 25),
      etn_reward: Math.max(0, Number(etn_reward) || 5),
      plays_count: 0,
      is_active: true,
    })
    .select()
    .single();

  if (dbError) throw createHttpError(500, dbError.message);
  return inserted;
}

async function deleteAdminSound(soundId) {
  const { data: sound } = await supabaseAdmin
    .from(TABLE_NAME)
    .select("audio_url")
    .eq("id", soundId)
    .single();

  if (sound?.audio_url?.includes("/storage/v1/object/public/sounds/")) {
    const storagePath = sound.audio_url.split("/storage/v1/object/public/sounds/")[1];
    if (storagePath) {
      await supabaseAdmin.storage.from("sounds").remove([storagePath]);
    }
  }

  const { error } = await supabaseAdmin
    .from(TABLE_NAME)
    .delete()
    .eq("id", soundId);

  if (error) throw createHttpError(500, error.message);
}

/* =========================================================
   USER SERVICE METHODS
   ========================================================= */

async function getUserSoundLibrary(userId) {
  const [{ data: sounds, error }, { data: unlocks }, { data: logs }] =
    await Promise.all([
      supabaseAdmin
        .from(TABLE_NAME)
        .select("*")
        .eq("is_active", true)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("sound_unlocks")
        .select("sound_id")
        .eq("user_id", userId),
      supabaseAdmin
        .from("sound_listen_logs")
        .select("sound_id, listened_seconds, completion_pct, reward_claimed")
        .eq("user_id", userId),
    ]);

  if (error) throw createHttpError(500, error.message);

  const unlockedIds = (unlocks || []).map((u) => u.sound_id);
  const logMap = new Map((logs || []).map((l) => [l.sound_id, l]));

  const enrichedSounds = (sounds || []).map((s) => {
    const log = logMap.get(s.id);
    return {
      ...s,
      user_progress: {
        listened_seconds: log?.listened_seconds || 0,
        completion_pct: Number(log?.completion_pct) || 0,
        reward_claimed: Boolean(log?.reward_claimed),
      },
    };
  });

  return { sounds: enrichedSounds, unlockedIds };
}

async function incrementPlayCount(soundId) {
  const { data: sound } = await supabaseAdmin
    .from(TABLE_NAME)
    .select("plays_count")
    .eq("id", soundId)
    .single();

  if (sound) {
    await supabaseAdmin
      .from(TABLE_NAME)
      .update({ plays_count: (sound.plays_count || 0) + 1 })
      .eq("id", soundId);
  }
}

async function unlockPaidSound({ userId, soundId }) {
  const { data: sound, error: soundErr } = await supabaseAdmin
    .from(TABLE_NAME)
    .select("*")
    .eq("id", soundId)
    .single();

  if (soundErr || !sound) throw createHttpError(404, "Sound track not found.");

  const price = Number(sound.price_eternian) || 0;
  if (!sound.is_paid || price <= 0) {
    return { message: "Track is already free.", unlocked: true };
  }

  const { data: existingUnlock } = await supabaseAdmin
    .from("sound_unlocks")
    .select("id")
    .eq("user_id", userId)
    .eq("sound_id", soundId)
    .maybeSingle();

  if (existingUnlock) {
    return { message: "Track already unlocked.", unlocked: true };
  }

  const { data: profile, error: profErr } = await supabaseAdmin
    .from("profiles")
    .select("*")
    .eq("id", userId)
    .single();

  if (profErr || !profile) throw createHttpError(404, "User profile not found.");

  const balanceCol = [
    "credits_balance",
    "etn_balance",
    "eternian_money",
    "balance",
  ].find((col) => col in profile);

  if (!balanceCol) throw createHttpError(500, "Balance column not found in profiles.");

  const currentBalance = Number(profile[balanceCol]) || 0;
  if (currentBalance < price) {
    throw createHttpError(400, "Insufficient Eternian Money balance.");
  }

  const newBalance = currentBalance - price;

  const { error: debitErr } = await supabaseAdmin
    .from("profiles")
    .update({ [balanceCol]: newBalance })
    .eq("id", userId);

  if (debitErr) throw createHttpError(500, debitErr.message);

  await supabaseAdmin.from("sound_unlocks").insert({
    user_id: userId,
    sound_id: soundId,
  });

  await supabaseAdmin.from("transactions").insert({
    user_id: userId,
    amount: price,
    type: "DEBIT",
    description: `Unlocked Soundscape: ${sound.title}`,
  });

  return {
    message: `Unlocked "${sound.title}"!`,
    unlocked: true,
    newBalance,
  };
}

async function recordListenProgressAndReward({
  userId,
  soundId,
  listenedSeconds,
  totalDuration,
}) {
  const { data: sound, error: soundErr } = await supabaseAdmin
    .from(TABLE_NAME)
    .select("*")
    .eq("id", soundId)
    .single();

  if (soundErr || !sound) throw createHttpError(404, "Sound track not found.");

  const effectiveDuration =
    totalDuration > 0 ? totalDuration : Number(sound.duration_seconds) || 1;
  const safeListened = Math.max(0, Math.min(listenedSeconds, effectiveDuration));
  const ratio = safeListened / effectiveDuration;
  const pct = Math.round(ratio * 1000) / 10;

  const { data: existingLog, error: logErr } = await supabaseAdmin
    .from("sound_listen_logs")
    .select("*")
    .eq("user_id", userId)
    .eq("sound_id", soundId)
    .maybeSingle();

  if (logErr) throw createHttpError(500, logErr.message);

  const maxListened = Math.max(
    existingLog?.listened_seconds || 0,
    Math.floor(safeListened)
  );
  const maxPct = Math.max(Number(existingLog?.completion_pct) || 0, pct);

  if (existingLog?.reward_claimed) {
    return {
      rewardAwarded: false,
      alreadyClaimed: true,
      completionPct: maxPct,
    };
  }

  // Trigger XP + Eternian Money transfer at >= 70% completion
  if (ratio >= COMPLETION_THRESHOLD) {
    const xpGain = Math.max(0, Number(sound.xp_reward ?? 25));
    const etnGain = Math.max(0, Number(sound.etn_reward ?? 5));

    const { data: profile, error: profErr } = await supabaseAdmin
      .from("profiles")
      .select("*")
      .eq("id", userId)
      .single();

    if (profErr || !profile) {
      throw createHttpError(500, profErr?.message || "User profile not found.");
    }

    const xpCol = ["xp_points", "xp", "total_xp", "wellbeing_xp"].find(
      (col) => col in profile
    );
    const balanceCol = [
      "credits_balance",
      "etn_balance",
      "eternian_money",
      "balance",
    ].find((col) => col in profile);

    const updatePayload = {};
    let newXp = 0;
    let newBalance = 0;

    if (xpCol) {
      newXp = (Number(profile[xpCol]) || 0) + xpGain;
      updatePayload[xpCol] = newXp;
    }
    if (balanceCol) {
      newBalance = (Number(profile[balanceCol]) || 0) + etnGain;
      updatePayload[balanceCol] = newBalance;
    }

    if (Object.keys(updatePayload).length === 0) {
      throw createHttpError(
        500,
        `No XP or Eternian Money column found in profiles (${Object.keys(profile).join(", ")})`
      );
    }

    // 1. Transfer XP + Eternian Money to user's profile
    const { error: updateErr } = await supabaseAdmin
      .from("profiles")
      .update(updatePayload)
      .eq("id", userId);

    if (updateErr) throw createHttpError(500, updateErr.message);

    // 2. Mark reward as claimed ONLY after profile update succeeds
    const { error: upsertErr } = await supabaseAdmin
      .from("sound_listen_logs")
      .upsert(
        {
          user_id: userId,
          sound_id: soundId,
          listened_seconds: maxListened,
          completion_pct: maxPct,
          reward_claimed: true,
          claimed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,sound_id" }
      );

    if (upsertErr) throw createHttpError(500, upsertErr.message);

    // 3. Record Eternian Money credit in wallet transaction ledger
    if (etnGain > 0) {
      await supabaseAdmin.from("transactions").insert({
        user_id: userId,
        amount: etnGain,
        type: "CREDIT",
        description: `Sound Therapy 70% Reward: ${sound.title}`,
      });
    }

    console.log(
      `✅ [70% Reward Transferred] user=${userId} | +${xpGain} XP (${xpCol}: ${newXp}) | +${etnGain} ETN (${balanceCol}: ${newBalance})`
    );

    return {
      rewardAwarded: true,
      alreadyClaimed: false,
      completionPct: maxPct,
      xpEarned: xpGain,
      etnEarned: etnGain,
      newXp,
      newBalance,
      message: `🎉 70% completed! +${xpGain} XP & +${etnGain} ETN transferred to your account!`,
    };
  }

  await supabaseAdmin.from("sound_listen_logs").upsert(
    {
      user_id: userId,
      sound_id: soundId,
      listened_seconds: maxListened,
      completion_pct: maxPct,
      reward_claimed: false,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id,sound_id" }
  );

  return {
    rewardAwarded: false,
    alreadyClaimed: false,
    completionPct: maxPct,
  };
}

const XP_PER_ETN = 5; // 5 XP = 1 Eternian Money (ETN)

async function convertXpToEternianMoney({ userId, xpAmount }) {
  const requestedXp = Math.floor(Number(xpAmount) || 0);

  if (requestedXp < XP_PER_ETN || requestedXp % XP_PER_ETN !== 0) {
    throw createHttpError(
      400,
      `Enter a valid multiple of ${XP_PER_ETN} XP (e.g., 5, 10, 25).`
    );
  }

  const { data: profile, error: profErr } = await supabaseAdmin
    .from("profiles")
    .select("*")
    .eq("id", userId)
    .single();

  if (profErr || !profile) {
    throw createHttpError(404, "User profile not found.");
  }

  const xpCol = ["xp_points", "xp", "total_xp", "wellbeing_xp"].find(
    (col) => col in profile
  );
  const balanceCol = [
    "credits_balance",
    "etn_balance",
    "eternian_money",
    "balance",
  ].find((col) => col in profile);

  if (!xpCol || !balanceCol) {
    throw createHttpError(500, "XP or Eternian Money column not found in profile.");
  }

  const currentXp = Number(profile[xpCol]) || 0;
  const currentBalance = Number(profile[balanceCol]) || 0;

  if (currentXp < requestedXp) {
    throw createHttpError(
      400,
      `Insufficient XP. You currently have ${currentXp} XP.`
    );
  }

  const etnEarned = Math.floor(requestedXp / XP_PER_ETN);
  const newXp = currentXp - requestedXp;
  const newBalance = currentBalance + etnEarned;

  const { error: updateErr } = await supabaseAdmin
    .from("profiles")
    .update({
      [xpCol]: newXp,
      [balanceCol]: newBalance,
    })
    .eq("id", userId);

  if (updateErr) throw createHttpError(500, updateErr.message);

  // Record in Eternia Wallet transaction ledger
  await supabaseAdmin.from("transactions").insert({
    user_id: userId,
    amount: etnEarned,
    type: "CREDIT",
    description: `Converted ${requestedXp} XP → +${etnEarned} ETN (5 XP = 1 ETN)`,
  });

  return {
    message: `Converted ${requestedXp} XP into +${etnEarned} ETN!`,
    xpSpent: requestedXp,
    etnEarned,
    newXp,
    newBalance,
  };
}

module.exports = {
  getAllAdminSounds,
  createAdminSound,
  deleteAdminSound,
  getUserSoundLibrary,
  incrementPlayCount,
  unlockPaidSound,
  convertXpToEternianMoney,
  recordListenProgressAndReward,
};