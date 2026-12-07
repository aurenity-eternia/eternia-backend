const express = require("express");
const { createClient } = require("@supabase/supabase-js");
const authMiddleware = require("../middleware/auth");
const { uploadAudioSingle } = require("../middleware/uploadAudio");

let soundService = {};
try {
  soundService = require("../services/soundService");
} catch {
  soundService = {};
}

const router = express.Router();

const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const authenticate =
  typeof authMiddleware === "function"
    ? authMiddleware
    : authMiddleware.authenticate ||
      authMiddleware.authMiddleware ||
      authMiddleware.requireAuth ||
      authMiddleware.protect ||
      authMiddleware.verifyToken ||
      Object.values(authMiddleware).find((fn) => typeof fn === "function");

function getUserId(req) {
  return (
    req.user?.id ||
    req.user?.userId ||
    req.user?.sub ||
    req.userId ||
    req.profile?.id ||
    req.auth?.userId ||
    req.auth?.id ||
    null
  );
}

const allowAdmin = async (req, res, next) => {
  try {
    let rawRole =
      req.user?.role ||
      req.profile?.role ||
      req.user?.user_metadata?.role ||
      req.user?.app_metadata?.role ||
      req.role ||
      "";

    let normalized = String(rawRole).trim().toUpperCase().replace(/[\s-]+/g, "_");

    const userId = getUserId(req);
    if (
      normalized !== "ADMIN" &&
      normalized !== "SUPER_ADMIN" &&
      normalized !== "SYSTEM_ADMIN" &&
      userId
    ) {
      const { data: profile } = await supabaseAdmin
        .from("profiles")
        .select("role")
        .eq("id", userId)
        .maybeSingle();

      if (profile?.role) {
        normalized = String(profile.role).trim().toUpperCase().replace(/[\s-]+/g, "_");
      }
    }

    if (
      normalized === "ADMIN" ||
      normalized === "SUPER_ADMIN" ||
      normalized === "SYSTEM_ADMIN" ||
      req.user?.is_admin === true ||
      req.profile?.is_admin === true
    ) {
      return next();
    }

    return res.status(403).json({ message: "Admin access required." });
  } catch (err) {
    return res
      .status(500)
      .json({ message: err.message || "Role verification failed." });
  }
};

/* =========================================================
   ADMIN ROUTES (/api/admin/sounds)
   ========================================================= */

router.get("/admin/sounds", authenticate, allowAdmin, async (_req, res) => {
  try {
    if (soundService.getAllAdminSounds) {
      const sounds = await soundService.getAllAdminSounds();
      return res.json({ sounds });
    }
    const { data, error } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("*")
      .order("created_at", { ascending: false });
    if (error) throw new Error(error.message);
    res.json({ sounds: data || [] });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to load sounds." });
  }
});

router.post(
  "/admin/sounds",
  authenticate,
  allowAdmin,
  uploadAudioSingle("audio"),
  async (req, res) => {
    try {
      if (!soundService.createAdminSound) {
        return res.status(500).json({ message: "Sound upload service unavailable." });
      }
      const sound = await soundService.createAdminSound({
        file: req.file,
        payload: req.body,
      });
      res.status(201).json({
        message: "Sound uploaded successfully.",
        sound,
      });
    } catch (err) {
      res
        .status(err.status || 500)
        .json({ message: err.message || "Failed to upload sound." });
    }
  }
);

router.delete("/admin/sounds/:id", authenticate, allowAdmin, async (req, res) => {
  try {
    if (soundService.deleteAdminSound) {
      await soundService.deleteAdminSound(req.params.id);
    } else {
      await supabaseAdmin.from("wellbeing_sounds").delete().eq("id", req.params.id);
    }
    res.json({ message: "Sound deleted." });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to delete sound." });
  }
});

/* =========================================================
   USER ROUTES (/api/user/sounds)
   ========================================================= */

router.get("/user/sounds", authenticate, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ message: "User session not found." });
    }

    let baseResult = {};
    if (soundService.getUserSoundLibrary) {
      baseResult = await soundService.getUserSoundLibrary(userId);
    } else {
      const [{ data: sounds }, { data: unlocked }] = await Promise.all([
        supabaseAdmin
          .from("wellbeing_sounds")
          .select("*")
          .eq("is_published", true)
          .order("created_at", { ascending: false }),
        supabaseAdmin
          .from("user_unlocked_sounds")
          .select("sound_id")
          .eq("profile_id", userId),
      ]);
      const unlockedSet = new Set((unlocked || []).map((u) => u.sound_id));
      baseResult = {
        sounds: (sounds || []).map((s) => ({
          ...s,
          is_unlocked: !s.is_paid || unlockedSet.has(s.id),
        })),
      };
    }

    // Attach permanent xp_claimed flag & listened_seconds for each track
    const { data: progressRows } = await supabaseAdmin
      .from("user_sound_progress")
      .select("sound_id, listened_seconds, xp_claimed")
      .eq("user_id", userId);

    const progressMap = new Map((progressRows || []).map((p) => [p.sound_id, p]));
    const enrichedSounds = (baseResult.sounds || []).map((s) => {
      const prog = progressMap.get(s.id);
      return {
        ...s,
        listened_seconds: Number(prog?.listened_seconds || s.listened_seconds || 0),
        xp_claimed: Boolean(prog?.xp_claimed || s.xp_claimed),
      };
    });

    res.json({ ...baseResult, sounds: enrichedSounds });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to load sound library." });
  }
});

router.post("/user/sounds/:id/play", authenticate, async (req, res) => {
  try {
    if (soundService.incrementPlayCount) {
      await soundService.incrementPlayCount(req.params.id);
    } else {
      const { data: sound } = await supabaseAdmin
        .from("wellbeing_sounds")
        .select("plays_count")
        .eq("id", req.params.id)
        .single();
      if (sound) {
        await supabaseAdmin
          .from("wellbeing_sounds")
          .update({ plays_count: (sound.plays_count || 0) + 1 })
          .eq("id", req.params.id);
      }
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status || 500).json({ message: err.message });
  }
});

router.post("/user/sounds/:id/unlock", authenticate, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ message: "User session not found." });
    }

    if (soundService.unlockPaidSound) {
      const result = await soundService.unlockPaidSound({
        userId,
        soundId: req.params.id,
      });
      return res.json(result);
    }

    const { data: sound } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("*")
      .eq("id", req.params.id)
      .single();

    if (!sound) return res.status(404).json({ message: "Track not found." });

    const cost = Number(sound.price_eternian || 0);
    if (sound.is_paid && cost > 0) {
      const { data: prof } = await supabaseAdmin
        .from("profiles")
        .select("credits_balance")
        .eq("id", userId)
        .single();

      const bal = Number(prof?.credits_balance || 0);
      if (bal < cost) {
        return res.status(400).json({ message: `Insufficient balance (${cost} ETN required).` });
      }

      await supabaseAdmin
        .from("profiles")
        .update({ credits_balance: bal - cost })
        .eq("id", userId);
    }

    await supabaseAdmin.from("user_unlocked_sounds").upsert({
      profile_id: userId,
      sound_id: sound.id,
    });

    res.json({ unlocked: true });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to unlock track." });
  }
});

// Listen progress + ONE-TIME XP claim at >= 70% completion
router.post("/user/sounds/:id/progress", authenticate, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ message: "User session not found." });
    }

    const soundId = req.params.id;
    const listenedSeconds = Number(req.body.listenedSeconds) || 0;
    const totalDuration = Number(req.body.totalDuration) || 0;

    // 1. Check existing progress row for this user + sound
    const { data: existing } = await supabaseAdmin
      .from("user_sound_progress")
      .select("*")
      .eq("user_id", userId)
      .eq("sound_id", soundId)
      .maybeSingle();

    const maxListened = Math.max(Number(existing?.listened_seconds || 0), listenedSeconds);

    // 2. If already claimed once, permanently block any repeat XP reward
    if (existing?.xp_claimed) {
      await supabaseAdmin
        .from("user_sound_progress")
        .update({
          listened_seconds: maxListened,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id);

      return res.json({
        xp_claimed: true,
        alreadyClaimed: true,
        xpAwarded: 0,
        listened_seconds: maxListened,
        message: "XP already claimed for this track.",
      });
    }

    // 3. Require at least 70% of track duration listened
    const percent = totalDuration > 0 ? (maxListened / totalDuration) * 100 : 0;

    if (percent < 70) {
      await supabaseAdmin.from("user_sound_progress").upsert(
        {
          user_id: userId,
          sound_id: soundId,
          listened_seconds: maxListened,
          xp_claimed: false,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,sound_id" }
      );

      return res.json({
        xp_claimed: false,
        alreadyClaimed: false,
        xpAwarded: 0,
        percent: Math.round(percent),
        listened_seconds: maxListened,
      });
    }

    // 4. First time reaching >= 70%: mark xp_claimed = true before crediting XP
    const { error: upsertErr } = await supabaseAdmin
      .from("user_sound_progress")
      .upsert(
        {
          user_id: userId,
          sound_id: soundId,
          listened_seconds: maxListened,
          xp_claimed: true,
          claimed_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,sound_id" }
      );

    if (upsertErr) throw new Error(upsertErr.message);

    // 5. Credit track XP reward once to user's profile
    const { data: sound } = await supabaseAdmin
      .from("wellbeing_sounds")
      .select("xp_reward")
      .eq("id", soundId)
      .single();

    const xpReward = Math.max(1, Number(sound?.xp_reward ?? 10));

    const { data: prof } = await supabaseAdmin
      .from("profiles")
      .select("xp_points")
      .eq("id", userId)
      .single();

    const updatedXp = Number(prof?.xp_points ?? 0) + xpReward;

    await supabaseAdmin
      .from("profiles")
      .update({ xp_points: updatedXp })
      .eq("id", userId);

    res.json({
      xp_claimed: true,
      alreadyClaimed: false,
      xpAwarded: xpReward,
      xp_points: updatedXp,
      listened_seconds: maxListened,
      message: `+${xpReward} Wellbeing XP claimed!`,
    });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to update progress." });
  }
});

router.post("/user/wallet/convert-xp", authenticate, async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) {
      return res.status(401).json({ message: "User session not found." });
    }

    if (soundService.convertXpToEternianMoney) {
      const result = await soundService.convertXpToEternianMoney({
        userId,
        xpAmount: req.body.xpAmount,
      });
      return res.json(result);
    }

    const xpToSpend = Number(req.body.xpAmount || req.body.xp || 0);
    if (!Number.isInteger(xpToSpend) || xpToSpend < 5 || xpToSpend % 5 !== 0) {
      return res.status(400).json({ message: "Enter XP in multiples of 5 (5 XP = 1 ETN)." });
    }

    const { data: prof } = await supabaseAdmin
      .from("profiles")
      .select("xp_points, credits_balance")
      .eq("id", userId)
      .single();

    const currentXp = Number(prof?.xp_points ?? 0);
    if (currentXp < xpToSpend) {
      return res.status(400).json({ message: "Not enough Wellbeing XP." });
    }

    const etnEarned = Math.floor(xpToSpend / 5);
    const updatedXp = currentXp - xpToSpend;
    const updatedBalance = Number(prof?.credits_balance ?? 0) + etnEarned;

    await supabaseAdmin
      .from("profiles")
      .update({ xp_points: updatedXp, credits_balance: updatedBalance })
      .eq("id", userId);

    res.json({
      xp_points: updatedXp,
      credits_balance: updatedBalance,
      message: `Converted ${xpToSpend} XP into +${etnEarned} ETN!`,
    });
  } catch (err) {
    res
      .status(err.status || 500)
      .json({ message: err.message || "Failed to convert XP." });
  }
});

module.exports = router;