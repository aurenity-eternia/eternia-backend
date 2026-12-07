const { supabaseAdmin } = require("../config/supabase");

function getTodayDateString() {
  // Uses YYYY-MM-DD in IST (UTC+5:30)
  const istNow = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  return istNow.toISOString().slice(0, 10);
}

function getYesterdayDateString() {
  const istYesterday = new Date(Date.now() + 5.5 * 60 * 60 * 1000 - 86400000);
  return istYesterday.toISOString().slice(0, 10);
}

async function recordDailyStreak(profileId) {
  const { data: profile, error } = await supabaseAdmin
    .from("profiles")
    .select("id, current_streak, longest_streak, last_streak_date")
    .eq("id", profileId)
    .maybeSingle();

  if (error || !profile) return null;

  const today = getTodayDateString();
  const yesterday = getYesterdayDateString();
  const lastDate = profile.last_streak_date ? String(profile.last_streak_date).slice(0, 10) : null;

  // Already checked in today -> return current values without incrementing again
  if (lastDate === today) {
    return {
      current_streak: profile.current_streak || 1,
      longest_streak: profile.longest_streak || 1,
      last_streak_date: today,
      updatedToday: false,
    };
  }

  // Consecutive day -> increment; missed a day -> reset to 1
  const nextStreak = lastDate === yesterday ? (profile.current_streak || 0) + 1 : 1;
  const nextLongest = Math.max(nextStreak, profile.longest_streak || 0);

  const { data: updated, error: updateErr } = await supabaseAdmin
    .from("profiles")
    .update({
      current_streak: nextStreak,
      longest_streak: nextLongest,
      last_streak_date: today,
      updated_at: new Date().toISOString(),
    })
    .eq("id", profileId)
    .select("current_streak, longest_streak, last_streak_date")
    .single();

  if (updateErr) throw new Error(updateErr.message);

  return {
    ...updated,
    updatedToday: true,
  };
}

module.exports = { recordDailyStreak };